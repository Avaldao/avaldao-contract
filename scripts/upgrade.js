/**
 * Actualización de la implementación (base) de la app Avaldao de la DAO.
 *
 * El proxy (AppProxyUpgradeable) NO cambia de dirección: sólo se despliega una
 * nueva base y se registra en el Kernel con setApp(APP_BASES_NAMESPACE, appId, base).
 * El storage del proxy se conserva, por lo que los avales registrados y el
 * DOMAIN_SEPARATOR de EIP-712 siguen siendo válidos.
 *
 * Uso:
 *
 *   npx buidler run --network rskTestnet scripts/upgrade.js
 *
 *   DAO_CONTRACT_ADDRESS=0x... \
 *   npx buidler run --network rskTestnet scripts/upgrade.js
 *
 * Variables de entorno, todas opcionales:
 *
 *   DAO_CONTRACT_ADDRESS      Dirección del Kernel de la DAO. Si no se
 *                             especifica, se usa DEFAULT_DAO_ADDRESS.
 *   UPGRADE_APP_ADDRESS       Dirección del proxy esperado. Si se especifica,
 *                             se verifica que el Kernel y el appId del proxy
 *                             coincidan.
 *   UPGRADE_BASE_ADDRESS      Base ya desplegada a utilizar. Si no se
 *                             especifica, se despliega una nueva.
 *
 * Advertencias:
 *
 *   - El layout de storage de la nueva base debe ser compatible con el de la
 *     base actual: las variables nuevas van al final, sin reordenar ni eliminar
 *     las existentes.
 *   - initialize() no se vuelve a ejecutar (onlyInit de Aragon). Si la nueva
 *     versión agrega estado a inicializar, debe hacerse con una función de
 *     migración propia.
 *   - Los contratos Aval ya creados son inmutables: la actualización sólo
 *     afecta a los avales futuros.
 */

// Kernel de la DAO de Avaldao en RSK Testnet, utilizado por defecto.
//const DEFAULT_DAO_ADDRESS = '0x0ecadc44331509a486123e538a9b54447d109d70';
//Mainnet
const DEFAULT_DAO_ADDRESS = '0x4FDaCd7A2E7734298fFf59eA11Df0Cb2B0bf3b70';


const { hash } = require('eth-ens-namehash');

// La red se toma del runtime environment de buidler (el global network, fijado
// por la flag --network) y no se parsea de process.argv: buidler consume sus
// propios argumentos antes de cargar el script, por lo que un parseo manual
// puede no encontrar la flag y caer a un default equivocado. Confundir la red
// no sólo ensucia el reporte: sleep() decide la espera entre transacciones a
// partir de este valor.
const networkName = network.name;

const Kernel = artifacts.require('@aragon/os/build/contracts/kernel/Kernel');
const ACL = artifacts.require('@aragon/os/build/contracts/acl/ACL');
const Avaldao = artifacts.require('Avaldao');
const { deployAndLinkAvalFactory } = require('./libs');

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const APP_NAME = 'avaldao';

function sleep() {
    if (networkName === 'rskTestnet') {
        // 1 minuto
        return new Promise(resolve => setTimeout(resolve, 60000));
    } else if (networkName === 'rskMainnet') {
        // 5 minutos
        return new Promise(resolve => setTimeout(resolve, 300000));
    }
    return new Promise(resolve => setTimeout(resolve, 1));
}

async function main() {

    const daoAddress = process.env.DAO_CONTRACT_ADDRESS || DEFAULT_DAO_ADDRESS;
    const appAddressEsperada = process.env.UPGRADE_APP_ADDRESS;
    const baseAddressExistente = process.env.UPGRADE_BASE_ADDRESS;

    if (!web3.utils.isAddress(daoAddress)) {
        throw new Error(`La dirección de DAO ${daoAddress} no es válida.`);
    }

    const accounts = await web3.eth.getAccounts();
    const deployer = accounts[0];

    console.log(`${new Date().toISOString()}`);
    console.log(`Network: ${networkName} (${network.config.url || 'interna'})`);
    console.log(`Deployer: ${deployer}`);
    console.log(``);

    // ------------------------------------------------
    // Estado actual
    // ------------------------------------------------

    const dao = await Kernel.at(daoAddress);
    const acl = await ACL.at(await dao.acl());
    const namespace = await dao.APP_BASES_NAMESPACE();
    const appId = hash(APP_NAME);

    console.log(`Estado actual`);
    console.log(`-------------------------------------`);
    console.log(` - DAO: ${dao.address}`);
    console.log(` - ACL: ${acl.address}`);
    console.log(` - App: ${APP_NAME}`);
    console.log(` - App Id: ${appId}`);

    const baseAddressActual = await dao.getApp(namespace, appId);
    if (baseAddressActual === ZERO_ADDRESS) {
        throw new Error(`La app ${APP_NAME} no está instalada en la DAO ${dao.address}. Utilice el deploy en lugar de la actualización.`);
    }
    console.log(` - Base actual: ${baseAddressActual}`);

    // ------------------------------------------------
    // Verificaciones previas
    // ------------------------------------------------

    console.log(``);
    console.log(`Verificaciones previas`);
    console.log(`-------------------------------------`);

    const APP_MANAGER_ROLE = await dao.APP_MANAGER_ROLE();
    const puedeActualizar = await acl.hasPermission(deployer, dao.address, APP_MANAGER_ROLE);
    if (!puedeActualizar) {
        throw new Error(`El deployer ${deployer} no tiene APP_MANAGER_ROLE sobre el Kernel ${dao.address}.`);
    }
    console.log(` - APP_MANAGER_ROLE: OK`);

    if (appAddressEsperada) {
        // Se verifica que el proxy indicado pertenezca a esta DAO y a esta app.
        // Se consulta con eth_call directo para no depender del artifact del proxy.
        const proxyKernel = '0x' + (await web3.eth.call({
            to: appAddressEsperada,
            data: web3.utils.sha3('kernel()').substring(0, 10) // 0xd4aae0c4
        })).substring(26);
        const proxyAppId = await web3.eth.call({
            to: appAddressEsperada,
            data: web3.utils.sha3('appId()').substring(0, 10) // 0x80afdea8
        });
        if (proxyKernel.toLowerCase() !== dao.address.toLowerCase()) {
            throw new Error(`El proxy ${appAddressEsperada} pertenece al Kernel ${proxyKernel}, no a ${dao.address}.`);
        }
        if (proxyAppId.toLowerCase() !== appId.toLowerCase()) {
            throw new Error(`El proxy ${appAddressEsperada} tiene appId ${proxyAppId}, no el de ${APP_NAME} (${appId}).`);
        }
        console.log(` - Proxy ${appAddressEsperada}: OK`);
    }

    // ------------------------------------------------
    // Nueva base
    // ------------------------------------------------

    console.log(``);
    console.log(`Nueva base`);
    console.log(`-------------------------------------`);

    let baseAddressNueva;
    if (baseAddressExistente) {
        // Se especificó la base, por lo que no es desplegada.
        baseAddressNueva = (await Avaldao.at(baseAddressExistente)).address;
        console.log(` - Base: ${baseAddressNueva}`);
    } else {
        console.log(` Deploy AvalFactory`);
        const avalFactory = await deployAndLinkAvalFactory(artifacts, Avaldao, deployer);
        console.log(` - AvalFactory: ${avalFactory.address}`);
        await sleep();

        console.log(` Deploy Avaldao`);
        const base = await Avaldao.new({ from: deployer });
        baseAddressNueva = base.address;
        console.log(` - Base: ${baseAddressNueva}`);
        await sleep();
    }

    if (baseAddressNueva.toLowerCase() === baseAddressActual.toLowerCase()) {
        console.log(``);
        console.log(`La base indicada ya es la implementación actual. No se realizan cambios.`);
        return;
    }

    // ------------------------------------------------
    // Actualización
    // ------------------------------------------------

    console.log(``);
    console.log(`Actualización`);
    console.log(`-------------------------------------`);

    await dao.setApp(namespace, appId, baseAddressNueva, { from: deployer });
    await sleep();

    const baseAddressResultante = await dao.getApp(namespace, appId);
    if (baseAddressResultante.toLowerCase() !== baseAddressNueva.toLowerCase()) {
        throw new Error(`La actualización no se aplicó. Base registrada: ${baseAddressResultante}.`);
    }

    console.log(` - App: ${APP_NAME}`);
    console.log(` - Base anterior: ${baseAddressActual}`);
    console.log(` - Base actual: ${baseAddressResultante}`);
    console.log(``);
    console.log(`Actualización completada. La dirección del proxy no cambió.`);
}

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
