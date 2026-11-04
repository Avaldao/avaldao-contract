/**
 * Imprime el estado de un contrato Avaldao desplegado.
 *
 * Reporta la cantidad de avales registrados, el balance del fondo de garantía
 * (por token y total en fiat) y, para cada aval, su identificador, dirección,
 * estado y monto.
 *
 * Es de sólo lectura: no emite transacciones.
 *
 * Uso:
 *
 *   npx buidler run --network rskTestnet scripts/print-avaldao.js
 *
 *   AVALDAO_CONTRACT_ADDRESS=0x... \
 *   npx buidler run --network rskTestnet scripts/print-avaldao.js
 *
 * La dirección se toma de AVALDAO_CONTRACT_ADDRESS y, si no está definida, de
 * DEFAULT_AVALDAO_ADDRESS. Se resuelve así y no por parámetro de línea de
 * comandos porque buidler run no admite argumentos adicionales: su task recibe
 * un único positional (el path del script) y no le reenvía nada al subproceso.
 */

// Dirección del contrato Avaldao a imprimir por defecto.
//Testnet
//const DEFAULT_AVALDAO_ADDRESS = '0x0185e73DaaC1FBF56f71448477026A6A3Dd39aFE';

//Mainnet
const DEFAULT_AVALDAO_ADDRESS = '0x6DC9BCDD6fe5822D7E52Ac06E3ae740faa5d57a5';

const Avaldao = artifacts.require('Avaldao');
const Aval = artifacts.require('Aval');
const FondoGarantiaVault = artifacts.require('FondoGarantiaVault');
const ERC20 = artifacts.require('ERC20');
const AppProxyUpgradeable = artifacts.require('AppProxyUpgradeable');

// Dirección con la que aragonOS representa al ether nativo (EtherTokenConstant).
const ETH = '0x0000000000000000000000000000000000000000';

// Los estados se reportan por su índice, según el enum Status de Aval.sol.
const STATUS = ['Solicitado', 'Rechazado', 'Aceptado', 'Vigente', 'Finalizado'];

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
 * Obtiene la dirección de la implementación (base) detrás de un proxy de app
 * de Aragon.
 *
 * implementation() está definida en el propio AppProxyUpgradeable (ERC-897) y
 * resuelve contra el Kernel, por lo que siempre refleja la base vigente: es
 * equivalente a dao.getApp(APP_BASES_NAMESPACE, appId).
 *
 * Si la dirección no es un proxy upgradeable, la llamada no tiene respuesta
 * útil y se reporta como tal en lugar de interrumpir el reporte.
 */
async function getProxyInfo(proxyAddress) {
    try {
        const proxy = await AppProxyUpgradeable.at(proxyAddress);
        return {
            implementation: await proxy.implementation(),
            kernel: await proxy.kernel(),
            appId: await proxy.appId()
        };
    } catch (error) {
        return null;
    }
}

/**
 * Formatea un timestamp de bloque (segundos) como fecha ISO.
 */
function formatTimestamp(timestamp) {
    return new Date(Number(timestamp) * 1000).toISOString().substring(0, 10);
}

/**
 * Obtiene el símbolo de un token. ERC20 no exige symbol(), por lo que ante
 * cualquier falla se reporta la dirección.
 */
async function getTokenSymbol(tokenAddress) {
    if (tokenAddress === ETH) return 'RBTC';
    try {
        return await (await ERC20.at(tokenAddress)).symbol();
    } catch (error) {
        return tokenAddress;
    }
}

async function main() {

    const avaldaoAddress =
        process.env.AVALDAO_CONTRACT_ADDRESS || DEFAULT_AVALDAO_ADDRESS;

    if (!web3.utils.isAddress(avaldaoAddress)) {
        throw new Error(`La dirección ${avaldaoAddress} no es válida.`);
    }

    // Un address sin código responde toda llamada con 0x, lo que se decodifica
    // como valores vacíos en lugar de fallar. Se verifica antes de reportar.
    if (await web3.eth.getCode(avaldaoAddress) === '0x') {
        throw new Error(
            `No hay contrato desplegado en ${avaldaoAddress} en la red ${network.name}.`);
    }

    const avaldao = await Avaldao.at(avaldaoAddress);
    const vault = await FondoGarantiaVault.at(await avaldao.vault());
    const avalIds = await avaldao.getAvalIds();

    console.log(`${new Date().toISOString()}`);
    console.log(`Avaldao`);
    console.log(`-------------------------------------`);
    // La red la determina la flag --network de buidler run; sin ella se usa el
    // defaultNetwork del config (localhost). Se informa para no diagnosticar
    // contra una red equivocada.
    console.log(` - Network: ${network.name} (${network.config.url || 'interna'})`);
    console.log(` - Proxy: ${avaldao.address}`);
    const proxyInfo = await getProxyInfo(avaldaoAddress);
    if (proxyInfo) {
        console.log(` - Implementación: ${proxyInfo.implementation}`);
        console.log(` - DAO (Kernel): ${proxyInfo.kernel}`);
        console.log(` - App Id: ${proxyInfo.appId}`);
    } else {
        console.log(` - Implementación: (no es un AppProxyUpgradeable)`);
    }
    console.log(` - Fondo de garantía: ${vault.address}`);
    console.log(` - Avales: ${avalIds.length}`);

    // ------------------------------------------------
    // Fondo de garantía
    // ------------------------------------------------

    console.log(``);
    console.log(`Fondo de garantía`);
    console.log(`-------------------------------------`);

    const tokens = await vault.getTokens();
    if (tokens.length === 0) {
        console.log(` (sin tokens habilitados)`);
    }
    for (const token of tokens) {
        const balance = await vault.getTokenBalance(token);
        const simbolo = await getTokenSymbol(token);
        console.log(
            ` - ${simbolo.padEnd(6)} ${token}  ` +
            `${balance.amount.toString().padStart(26)}  ` +
            `${formatFiat(balance.amountFiat)}`);
    }
    console.log(` - Total: ${formatFiat(await vault.getTokensBalanceFiat())}`);

    // ------------------------------------------------
    // Avales
    // ------------------------------------------------

    console.log(``);
    console.log(`Avales`);
    console.log(`-------------------------------------`);

    if (avalIds.length === 0) {
        console.log(` (no hay avales registrados)`);
        return;
    }

    // La condición de desbloqueo se evalúa contra block.timestamp, no contra el
    // reloj local, que puede diferir del nodo.
    const ahora = (await web3.eth.getBlock('latest')).timestamp;

    let totalDesbloqueable = web3.utils.toBN(0);
    let cuotasDesbloqueablesTotal = 0;
    const avalesBloqueadosPorReclamo = [];

    // getAvalAddress recorre linealmente el arreglo de avales comparando el
    // keccak256 de cada id, por lo que resolver todos los ids es cuadrático.
    // Aceptable para un script de diagnóstico, no para la dApp.
    for (const id of avalIds) {
        const avalAddress = await avaldao.getAvalAddress(id);
        const aval = await Aval.at(avalAddress);
        const status = (await aval.status()).toNumber();
        const montoFiat = await aval.montoFiat();
        console.log(
            ` - ${id}  ${avalAddress}  ` +
            `${(STATUS[status] || `Desconocido (${status})`).padEnd(11)}  ` +
            `${formatFiat(montoFiat)}`);

        const cuotas = await getCuotasDesbloqueables(aval, status, ahora);
        if (cuotas.length === 0) continue;

        const conReclamo = await aval.hasReclamoVigente();
        if (conReclamo) {
            avalesBloqueadosPorReclamo.push(id);
        }

        for (const cuota of cuotas) {
            console.log(
                `     cuota ${String(cuota.numero).padStart(2)}  ` +
                `desbloqueo ${formatTimestamp(cuota.timestampDesbloqueo)}  ` +
                `${formatFiat(cuota.montoFiat)}` +
                `${conReclamo ? '  (retenida por reclamo vigente)' : ''}`);
            if (!conReclamo) {
                totalDesbloqueable = totalDesbloqueable.add(
                    web3.utils.toBN(cuota.montoFiat));
                cuotasDesbloqueablesTotal++;
            }
        }
    }

    // ------------------------------------------------
    // Fondos disponibles para desbloquear
    // ------------------------------------------------

    console.log(``);
    console.log(`Fondos disponibles para desbloquear`);
    console.log(`-------------------------------------`);
    console.log(` - Cuotas: ${cuotasDesbloqueablesTotal}`);
    console.log(` - Total: ${formatFiat(totalDesbloqueable)}`);

    if (avalesBloqueadosPorReclamo.length > 0) {
        console.log(
            ` - Excluidos por reclamo vigente: ` +
            `${avalesBloqueadosPorReclamo.join(', ')}`);
    }

    if (cuotasDesbloqueablesTotal > 1) {
        // _unlockFundCuota corta con break tras desbloquear una sola cuota, de
        // modo que unlockFunds() desbloquea a lo sumo una cuota por aval y por
        // ejecución. Se requieren tantas ejecuciones como cuotas vencidas
        // acumule el aval con más atraso.
        console.log(
            ` - Nota: cada ejecución de unlockFunds() desbloquea a lo sumo una ` +
            `cuota por aval.`);
    }
}

/**
 * Obtiene las cuotas del aval que ya están en condiciones de desbloquearse:
 * en estado Pendiente y con la fecha de desbloqueo cumplida.
 *
 * Replica la condición de Aval._unlockFundCuota. El aval debe estar Vigente:
 * en cualquier otro estado el desbloqueo revierte.
 *
 * @param aval contrato Aval.
 * @param status estado del aval, como índice del enum Status.
 * @param ahora timestamp del último bloque.
 */
async function getCuotasDesbloqueables(aval, status, ahora) {
    if (status !== STATUS.indexOf('Vigente')) {
        return [];
    }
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

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
