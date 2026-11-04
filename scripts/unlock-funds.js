/**
 * Ejecuta Avaldao.unlockFunds() sobre un contrato Avaldao desplegado.
 *
 * unlockFunds() recorre todos los avales Vigentes y desbloquea, para cada uno,
 * a lo sumo una cuota liberable (Aval._unlockFundCuota corta con break). Si un
 * aval acumula varias cuotas vencidas, deben ejecutarse tantas veces como
 * cuotas tenga el aval más atrasado.
 *
 * Para saber qué se va a desbloquear antes de emitir la transacción, puede
 * ejecutarse scripts/print-avaldao.js, que es de sólo lectura.
 *
 * Uso:
 *
 *   npx buidler run --network rskTestnet scripts/unlock-funds.js
 *
 *   AVALDAO_CONTRACT_ADDRESS=0x... \
 *   npx buidler run --network rskTestnet scripts/unlock-funds.js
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
const DEFAULT_AVALDAO_ADDRESS = '0x0185e73DaaC1FBF56f71448477026A6A3Dd39aFE';

const Avaldao = artifacts.require('Avaldao');
const Kernel = artifacts.require('@aragon/os/build/contracts/kernel/Kernel');
const ACL = artifacts.require('@aragon/os/build/contracts/acl/ACL');

const { getRevertReason, simulate } = require('./utils/revert-reason');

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
    console.log(`Avaldao.unlockFunds()`);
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

    // Se simula la llamada con eth_call antes de emitir la transacción: si
    // revierte, se reporta el motivo (ej. AVALDAO_AVAL_INVALID_STATUS) sin
    // gastar gas.
    const motivo = await simulate({
        from: sender,
        to: avaldao.address,
        data: avaldao.contract.methods.unlockFunds().encodeABI()
    });
    if (motivo) {
        throw new Error(`unlockFunds() revierte con: ${motivo}`);
    }
    console.log(` - Simulación: OK`);

    // ------------------------------------------------
    // Desbloqueo
    // ------------------------------------------------

    console.log(``);
    console.log(`Desbloqueo`);
    console.log(`-------------------------------------`);

    let receipt;
    try {
        receipt = await avaldao.unlockFunds({ from: sender });
    } catch (error) {
        // El estado puede haber cambiado entre la simulación y el envío.
        const motivoEnvio = getRevertReason(error);
        throw motivoEnvio
            ? new Error(`unlockFunds() revirtió con: ${motivoEnvio}`)
            : error;
    }

    console.log(` - Transacción: ${receipt.tx}`);
    console.log(` - Bloque: ${receipt.receipt.blockNumber}`);
    console.log(` - Gas utilizado: ${receipt.receipt.gasUsed}`);
    console.log(``);
    console.log(
        `Desbloqueo ejecutado. Cada ejecución desbloquea a lo sumo una cuota ` +
        `por aval: verificar con scripts/print-avaldao.js si quedan cuotas ` +
        `pendientes de desbloqueo.`);
}

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
