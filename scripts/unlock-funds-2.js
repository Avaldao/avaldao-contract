/**
 * Desbloquea fondos aval por aval, con Avaldao.unlockAvalFunds(address).
 *
 * A diferencia de scripts/unlock-funds.js, que llama a unlockFunds() y recorre
 * todos los avales en una única transacción, acá se emite una transacción por
 * aval. Eso tiene dos ventajas:
 *
 *   - Un aval que revierte (por ejemplo, por tener un reclamo vigente) no hace
 *     fallar el desbloqueo de los demás.
 *   - El consumo de gas por transacción no crece con la cantidad de avales
 *     registrados.
 *
 * Sólo se procesan los avales en estado Vigente: Aval._unlockFundCuota exige
 * ese estado y revierte en cualquier otro. Los avales Finalizados no pueden
 * tener cuotas pendientes, porque el estado Finalizado sólo se asigna bajo la
 * condición !hasCuotaPendiente().
 *
 * Al igual que unlockFunds(), cada llamada desbloquea a lo sumo una cuota por
 * aval: _unlockFundCuota corta con break tras la primera cuota liberable. El
 * script repite la llamada sobre el mismo aval mientras queden cuotas
 * desbloqueables, hasta MAX_INTENTOS_POR_AVAL.
 *
 * Uso:
 *
 *   npx buidler run --network rskTestnet scripts/unlock-funds-2.js
 *
 *   AVALDAO_CONTRACT_ADDRESS=0x... \
 *   npx buidler run --network rskTestnet scripts/unlock-funds-2.js
 *
 * La dirección se toma de AVALDAO_CONTRACT_ADDRESS y, si no está definida, de
 * DEFAULT_AVALDAO_ADDRESS. Se resuelve así y no por parámetro de línea de
 * comandos porque buidler run no admite argumentos adicionales: su task recibe
 * un único positional (el path del script) y no le reenvía nada al subproceso.
 *
 * La cuenta emisora es accounts[0] de la red configurada, que debe tener el rol
 * AVALDAO_ROLE sobre la app. El script lo verifica y aborta si no lo tiene.
 */

// Dirección del contrato Avaldao sobre el que desbloquear por defecto.
//Testnet
//const DEFAULT_AVALDAO_ADDRESS = '0x0185e73DaaC1FBF56f71448477026A6A3Dd39aFE';

//Mainnet
const DEFAULT_AVALDAO_ADDRESS = '0x6DC9BCDD6fe5822D7E52Ac06E3ae740faa5d57a5';
// Tope de llamadas por aval, como protección ante un aval que informe cuotas
// desbloqueables pero cuyo desbloqueo no avance.
const MAX_INTENTOS_POR_AVAL = 12;

const Avaldao = artifacts.require('Avaldao');
const Aval = artifacts.require('Aval');
const Kernel = artifacts.require('@aragon/os/build/contracts/kernel/Kernel');
const ACL = artifacts.require('@aragon/os/build/contracts/acl/ACL');

const { getRevertReason, simulate } = require('./utils/revert-reason');

// Los estados se reportan por su índice, según el enum Status de Aval.sol.
const STATUS = ['Solicitado', 'Rechazado', 'Aceptado', 'Vigente', 'Finalizado'];
const STATUS_VIGENTE = STATUS.indexOf('Vigente');

// Índice de CuotaStatus.Pendiente en el enum CuotaStatus de Aval.sol.
const CUOTA_STATUS_PENDIENTE = 0;

/**
 * Formatea un monto expresado en centavos de USD.
 */
function formatFiat(centavos) {
    const monto = web3.utils.toBN(centavos);
    const entero = monto.divn(100).toString();
    const decimal = monto.modn(100).toString().padStart(2, '0');
    return `USD ${entero}.${decimal}`;
}

/**
 * Obtiene las cuotas del aval en condiciones de desbloquearse: en estado
 * Pendiente y con la fecha de desbloqueo cumplida.
 *
 * Replica la condición de Aval._unlockFundCuota.
 *
 * @param aval contrato Aval.
 * @param ahora timestamp del último bloque.
 */
async function getCuotasDesbloqueables(aval, ahora) {
    const cuotasDesbloqueables = [];
    const cuotasCantidad = (await aval.cuotasCantidad()).toNumber();
    for (let i = 0; i < cuotasCantidad; i++) {
        const cuota = await aval.cuotas(i);
        const pendiente = cuota.status.toNumber() === CUOTA_STATUS_PENDIENTE;
        const vencida = cuota.timestampDesbloqueo.toNumber() <= ahora;
        if (pendiente && vencida) {
            cuotasDesbloqueables.push(cuota);
        }
    }
    return cuotasDesbloqueables;
}

/**
 * Releva el estado de todos los avales registrados y sus cuotas desbloqueables.
 *
 * Es de sólo lectura. Se ejecuta antes y después del desbloqueo para poder
 * contrastar ambos relevamientos.
 */
async function relevarAvales(avaldao) {
    // La condición de desbloqueo se evalúa contra block.timestamp, no contra el
    // reloj local, que puede diferir del nodo.
    const ahora = (await web3.eth.getBlock('latest')).timestamp;

    const relevamiento = [];
    // getAvalAddress recorre linealmente el arreglo de avales comparando el
    // keccak256 de cada id, por lo que resolver todos los ids es cuadrático.
    // Aceptable para un script operativo, no para la dApp.
    for (const id of await avaldao.getAvalIds()) {
        const avalAddress = await avaldao.getAvalAddress(id);
        const aval = await Aval.at(avalAddress);
        const status = (await aval.status()).toNumber();
        const esVigente = status === STATUS_VIGENTE;
        relevamiento.push({
            id,
            address: avalAddress,
            aval,
            status,
            esVigente,
            // Sólo los avales Vigentes pueden desbloquear: en otro estado
            // _unlockFundCuota revierte con ERROR_AVAL_INVALID_STATUS.
            conReclamo: esVigente ? await aval.hasReclamoVigente() : false,
            cuotas: esVigente ? await getCuotasDesbloqueables(aval, ahora) : []
        });
    }
    return relevamiento;
}

/**
 * Cuenta las cuotas desbloqueables de un relevamiento, separando las retenidas
 * por un reclamo vigente, que unlockFundAuto no puede liberar.
 */
function resumir(relevamiento) {
    const resumen = {
        avales: relevamiento.length,
        avalesVigentes: 0,
        cuotas: 0,
        cuotasRetenidas: 0,
        montoFiat: web3.utils.toBN(0)
    };
    for (const item of relevamiento) {
        if (item.esVigente) resumen.avalesVigentes++;
        for (const cuota of item.cuotas) {
            if (item.conReclamo) {
                resumen.cuotasRetenidas++;
            } else {
                resumen.cuotas++;
                resumen.montoFiat = resumen.montoFiat.add(
                    web3.utils.toBN(cuota.montoFiat));
            }
        }
    }
    return resumen;
}

/**
 * Imprime el detalle de los avales con cuotas desbloqueables y el total.
 */
function imprimirRelevamiento(titulo, relevamiento) {
    console.log(``);
    console.log(titulo);
    console.log(`-------------------------------------`);

    const resumen = resumir(relevamiento);

    for (const item of relevamiento) {
        if (item.cuotas.length === 0) continue;
        console.log(
            ` - ${item.id}  ${item.address}  ` +
            `${STATUS[item.status].padEnd(11)}  ` +
            `${item.cuotas.length} cuota(s)` +
            `${item.conReclamo ? '  (retenidas por reclamo vigente)' : ''}`);
    }

    console.log(` - Avales: ${resumen.avales} (${resumen.avalesVigentes} vigentes)`);
    console.log(` - Cuotas desbloqueables: ${resumen.cuotas}`);
    console.log(` - Monto desbloqueable: ${formatFiat(resumen.montoFiat)}`);
    if (resumen.cuotasRetenidas > 0) {
        console.log(` - Retenidas por reclamo vigente: ${resumen.cuotasRetenidas}`);
    }
    return resumen;
}

async function main() {

    const avaldaoAddress =
        process.env.AVALDAO_CONTRACT_ADDRESS || DEFAULT_AVALDAO_ADDRESS;

    if (!web3.utils.isAddress(avaldaoAddress)) {
        throw new Error(`La dirección ${avaldaoAddress} no es válida.`);
    }

    // Un address sin código responde toda llamada con 0x, lo que se decodifica
    // como valores vacíos en lugar de fallar. Se verifica antes de operar.
    if (await web3.eth.getCode(avaldaoAddress) === '0x') {
        throw new Error(
            `No hay contrato desplegado en ${avaldaoAddress} en la red ${network.name}.`);
    }

    const accounts = await web3.eth.getAccounts();
    const sender = accounts[1];

    const avaldao = await Avaldao.at(avaldaoAddress);

    console.log(`${new Date().toISOString()}`);
    console.log(`Avaldao.unlockAvalFunds()`);
    console.log(`-------------------------------------`);
    console.log(` - Network: ${network.name} (${network.config.url || 'interna'})`);
    console.log(` - Avaldao: ${avaldao.address}`);
    console.log(` - Emisor: ${sender}`);

    // ------------------------------------------------
    // Verificaciones previas
    // ------------------------------------------------

    const dao = await Kernel.at(await avaldao.kernel());
    const acl = await ACL.at(await dao.acl());
    const AVALDAO_ROLE = await avaldao.AVALDAO_ROLE();

    const puedeDesbloquear = await acl.hasPermission(
        sender, avaldao.address, AVALDAO_ROLE);
    if (!puedeDesbloquear) {
        throw new Error(
            `El emisor ${sender} no tiene AVALDAO_ROLE sobre ${avaldao.address}.`);
    }
    console.log(` - AVALDAO_ROLE: OK`);

    // ------------------------------------------------
    // Estado inicial
    // ------------------------------------------------

    const relevamientoInicial = await relevarAvales(avaldao);
    const resumenInicial = imprimirRelevamiento(
        `Cuotas desbloqueables (antes)`, relevamientoInicial);

    if (resumenInicial.cuotas === 0) {
        console.log(``);
        console.log(`No hay cuotas para desbloquear. No se emiten transacciones.`);
        return;
    }

    // ------------------------------------------------
    // Desbloqueo
    // ------------------------------------------------

    console.log(``);
    console.log(`Desbloqueo`);
    console.log(`-------------------------------------`);

    let cuotasDesbloqueadas = 0;
    let avalesConError = 0;

    for (const item of relevamientoInicial) {
        if (item.cuotas.length === 0) continue;
        if (item.conReclamo) {
            console.log(
                ` - ${item.id}: omitido, tiene un reclamo vigente ` +
                `(unlockFundAuto revierte con AVALDAO_AVAL_CON_RECLAMO).`);
            continue;
        }

        // Cada llamada desbloquea a lo sumo una cuota, por lo que se repite
        // mientras el aval tenga cuotas liberables.
        const intentos = Math.min(item.cuotas.length, MAX_INTENTOS_POR_AVAL);
        for (let i = 0; i < intentos; i++) {
            const resultado = await unlockAvalFunds(avaldao, item, sender);
            if (resultado.error) {
                console.log(` - ${item.id}: ${resultado.error}`);
                avalesConError++;
                break;
            }
            cuotasDesbloqueadas++;
            console.log(
                ` - ${item.id}: cuota desbloqueada  ` +
                `tx ${resultado.tx}  gas ${resultado.gasUsed}`);
        }
    }

    // ------------------------------------------------
    // Estado final
    // ------------------------------------------------

    const resumenFinal = imprimirRelevamiento(
        `Cuotas desbloqueables (después)`, await relevarAvales(avaldao));

    console.log(``);
    console.log(`Resultado`);
    console.log(`-------------------------------------`);
    console.log(` - Cuotas desbloqueadas: ${cuotasDesbloqueadas}`);
    console.log(
        ` - Cuotas desbloqueables: ${resumenInicial.cuotas} -> ${resumenFinal.cuotas}`);
    if (avalesConError > 0) {
        console.log(` - Avales con error: ${avalesConError}`);
    }
}

/**
 * Emite una transacción de desbloqueo sobre un aval, simulándola primero para
 * no gastar gas si va a revertir.
 *
 * Devuelve { tx, gasUsed } si el desbloqueo se aplicó, o { error } con el
 * motivo de la reversión.
 */
async function unlockAvalFunds(avaldao, item, sender) {
    const data = avaldao.contract.methods
        .unlockAvalFunds(item.address)
        .encodeABI();

    const motivo = await simulate({ from: sender, to: avaldao.address, data });
    if (motivo) {
        return { error: `revierte con ${motivo}` };
    }

    try {
        const receipt = await avaldao.unlockAvalFunds(item.address, { from: sender });
        return { tx: receipt.tx, gasUsed: receipt.receipt.gasUsed };
    } catch (error) {
        // El estado puede haber cambiado entre la simulación y el envío.
        return { error: `revirtió con ${getRevertReason(error) || error.message}` };
    }
}

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
