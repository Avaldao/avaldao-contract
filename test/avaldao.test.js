const { ObjectId } = require('bson');
const { assertRevert } = require('@aragon/test-helpers/assertThrow')
const { getEventArgument } = require('@aragon/test-helpers/events')
const { newDao, newApp } = require('../scripts/dao')
const { newAvaldao, getAvales, INFO_CID } = require('./helpers/avaldao')
const { assertAval } = require('./helpers/asserts')
const { createPermission, grantPermission } = require('../scripts/permissions')
const { errors } = require('./helpers/errors')
const Avaldao = artifacts.require('Avaldao')
const Aval = artifacts.require('Aval')
const FondoGarantiaVault = artifacts.require('FondoGarantiaVault')
//Price providers
const ExchangeRateProvider = artifacts.require('ExchangeRateProvider')
const MoCStateMock = artifacts.require('./mocks/MoCStateMock')
const RoCStateMock = artifacts.require('./mocks/RoCStateMock')
const RifTokenMock = artifacts.require('./mocks/RifTokenMock')
const DocTokenMock = artifacts.require('./mocks/DocTokenMock')
const BN = require('bn.js');
const { signHash } = require('./helpers/sign')
const bre = require("@nomiclabs/buidler")
const web3 = require("web3")
const { buildCuotas, generateTypedData, signAval, recoverTypedData } = require('./utils');



const nCuotas = 6;
const sdays = 24 * 60 * 60;
const installmentDuration = 7 * sdays;

const _buildCuotas = () => buildCuotas(nCuotas, installmentDuration);

const AVAL_STATUS_SOLICITADO = 0; //offchain
const AVAL_STATUS_RECHAZADO = 1; //offchain
const AVAL_STATUS_ACEPTADO = 2;
const AVAL_STATUS_VIGENTE = 3;
const AVAL_STATUS_FINALIZADO = 4;

// 0: CuotaStatus.Pendiente;
const AVAL_CUOTA_STATUS_PENDIENTE = 0;

const VERSION = '1';

contract('Avaldao App', (accounts) => {
    const [
        deployerAddress,
        avaldaoAddress,
        solicitanteAddress,
        comercianteAddress,
        avaladoAddress,
        notAuthorized
    ] = accounts;

    /**
     * Obtiene las claves privadas de las direcciones recibidas, respetando su
     * orden. Las cuentas de buidlerevm se corresponden una a una, y en el mismo
     * orden, con las de bre.network.config.accounts.
     */
    const getPrivateKeys = (addresses) => addresses.map(address => {
        const index = accounts.findIndex(
            account => account.toLowerCase() === address.toLowerCase());
        assert.notEqual(index, -1, `No se encontró la clave privada de ${address}.`);
        return bre.network.config.accounts[index].privateKey;
    });

    let avaldaoBase, avaldao;
    let fondoGarantiaVaultBase, fondoGarantiaVault;
    let RBTC;
    let RBTC_PRICE;
    let RIF_PRICE;
    let DOC_PRICE;
    let CHAIN_ID;

    before(async () => {
        avaldaoBase = await newAvaldao(deployerAddress);
        fondoGarantiaVaultBase = await FondoGarantiaVault.new({ from: deployerAddress });
        // Setup constants
        SET_EXCHANGE_RATE_PROVIDER_ROLE = await avaldaoBase.SET_EXCHANGE_RATE_PROVIDER_ROLE();
        ENABLE_TOKEN_ROLE = await avaldaoBase.ENABLE_TOKEN_ROLE();
        TRANSFER_ROLE = await fondoGarantiaVaultBase.TRANSFER_ROLE();
        RBTC = '0x0000000000000000000000000000000000000000';
        RBTC_PRICE = new BN('84199780000000000000000'); // Precio del RBTC: 84199,78 US$
        RIF_PRICE = new BN('00000391974000000000000'); // Precio del RIF: 0,391974 US$
        DOC_PRICE = new BN('00001000000000000000000'); // Precio del DOC: 1,00 US$
        CHAIN_ID = await bre.getChainId();
    })

    beforeEach(async () => {

        // Deploy de la DAO
        const { dao, acl } = await newDao(deployerAddress);

        // Deploy de contratos y proxies
        const avaldaoContractAddress = await newApp(dao, "avaldao", avaldaoBase.address, deployerAddress);
        const vaultAddress = await newApp(dao, "fondoGarantiaVault", fondoGarantiaVaultBase.address, deployerAddress);
        avaldao = await Avaldao.at(avaldaoContractAddress);
        fondoGarantiaVault = await FondoGarantiaVault.at(vaultAddress);

        const AVALDAO_ROLE = await avaldao.AVALDAO_ROLE();

        // Configuración de permisos
        await createPermission(acl, deployerAddress, fondoGarantiaVault.address, SET_EXCHANGE_RATE_PROVIDER_ROLE, deployerAddress);
        await createPermission(acl, deployerAddress, fondoGarantiaVault.address, ENABLE_TOKEN_ROLE, deployerAddress);

        await createPermission(acl, avaldaoAddress, avaldao.address, AVALDAO_ROLE, deployerAddress);

        // Avaldao transfiere fondos desde el fondo de garantía hacia los avales.
        await createPermission(acl, avaldao.address, fondoGarantiaVault.address, TRANSFER_ROLE, deployerAddress);

        // Inicialización
        await fondoGarantiaVault.initialize()
        await avaldao.initialize(fondoGarantiaVault.address, "Avaldao", VERSION, CHAIN_ID, avaldaoContractAddress);

        // Se habilita el RBTC para mantener fondos de garantía.
        await fondoGarantiaVault.enableToken(RBTC, { from: deployerAddress });

        //Inicializacion de Token y Price Provider

        const rifTokenMock = await RifTokenMock.new({ from: deployerAddress });
        const docTokenMock = await DocTokenMock.new({ from: deployerAddress });

        const moCStateMock = await MoCStateMock.new(RBTC_PRICE);
        const roCStateMock = await RoCStateMock.new(RIF_PRICE);
        const exchangeRateProvider = await ExchangeRateProvider.new(
            moCStateMock.address,
            roCStateMock.address,
            rifTokenMock.address,
            docTokenMock.address,
            DOC_PRICE,
            { from: deployerAddress });

        await fondoGarantiaVault.setExchangeRateProvider(exchangeRateProvider.address);
    });

    context('Inicialización', function () {

        it('Falla al reinicializar', async () => {

            await assertRevert(avaldao.initialize(fondoGarantiaVault.address, "Avaldao", VERSION, CHAIN_ID, avaldao.address), errors.INIT_ALREADY_INITIALIZED)
        })
    });

    context('Manejo de Avales', function () {

        it('Creación de Aval', async () => {

            const avalId = '6130197bf45de20013f29190';
            const montoFiat = 60000;

            const usersArr = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];

            const { cuotas, timestampCuotas } = _buildCuotas();

            let receipt = await avaldao.saveAval(
                avalId,
                INFO_CID,
                usersArr,
                montoFiat,
                timestampCuotas,
                { from: avaldaoAddress }
            );

            let avalEventId = getEventArgument(receipt, 'SaveAval', 'id');

            assert.equal(avalEventId, avalId);

            let avales = await getAvales(avaldao);

            assert.equal(avales.length, 1)
            assertAval(avales[0], {
                id: avalId,
                infoCid: INFO_CID,
                avaldao: avaldaoAddress,
                solicitante: solicitanteAddress,
                comerciante: comercianteAddress,
                avalado: avaladoAddress,
                montoFiat: montoFiat,
                cuotasCantidad: timestampCuotas.length / 2,
                cuotas: cuotas,
                status: AVAL_STATUS_ACEPTADO
            });
        });

        //Solo el avaldao puede crear avales
        it('Creación de Aval no autorizado - Solicitante', async () => {

            const avalId = '613147122919060012190e66';
            const montoFiat = 60000;

            const usersArr = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];

            const { timestampCuotas } = _buildCuotas();

            await assertRevert(avaldao.saveAval(
                avalId,
                INFO_CID,
                usersArr,
                montoFiat,
                timestampCuotas,
                {
                    from: solicitanteAddress
                }
            ), errors.APP_AUTH_FAILED)
        });
        it('Creación de Aval no autorizado - Comerciante', async () => {

            const avalId = '613147122919060012190e66';
            const montoFiat = 60000;

            const usersArr = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];

            const { timestampCuotas } = _buildCuotas();

            await assertRevert(avaldao.saveAval(
                avalId,
                INFO_CID,
                usersArr,
                montoFiat,
                timestampCuotas,
                {
                    from: comercianteAddress
                }
            ), errors.APP_AUTH_FAILED)
        });
        it('Creación de Aval no autorizado - Avalado', async () => {

            const avalId = '613147122919060012190e66';
            const montoFiat = 60000;

            const usersArr = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];

            const { timestampCuotas } = _buildCuotas();
            await assertRevert(avaldao.saveAval(
                avalId,
                INFO_CID,
                usersArr,
                montoFiat,
                timestampCuotas,
                {
                    from: avaladoAddress
                }
            ), errors.APP_AUTH_FAILED)
        });

        it('Creación de Aval no autorizado', async () => {

            const avalId = '613147122919060012190e66';
            const montoFiat = 60000;

            const usersArr = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];

            const { timestampCuotas } = _buildCuotas();
            await assertRevert(avaldao.saveAval(
                avalId,
                INFO_CID,
                usersArr,
                montoFiat,
                timestampCuotas,
                {
                    from: notAuthorized
                }
            ), errors.APP_AUTH_FAILED)
        });
    });

    context('Validación de avales', function () {

        const montoFiat = 60000;
        let users;

        beforeEach(async () => {
            users = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];
        });

        const toHex = (ts) => web3.utils.numberToHex(ts);

        const latestTimestamp = async () =>
            (await bre.web3.eth.getBlock('latest')).timestamp;

        const saveAval = (usersArr, monto, timestampCuotas) => avaldao.saveAval(
            new ObjectId().toString(),
            INFO_CID,
            usersArr,
            monto,
            timestampCuotas,
            { from: avaldaoAddress }
        );

        /**
         * Timestamps de cuotas futuras, a partir del bloque actual.
         */
        const futureCuotas = async (cantidad) => {
            const start = await latestTimestamp();
            const timestampCuotas = [];
            for (let i = 1; i <= cantidad; i++) {
                const vencimiento = start + i * installmentDuration;
                timestampCuotas.push(toHex(vencimiento));
                timestampCuotas.push(toHex(vencimiento + 10 * sdays));
            }
            return timestampCuotas;
        };

        it('Falla con identificador de aval duplicado', async () => {
            const avalId = new ObjectId().toString();
            const timestampCuotas = await futureCuotas(1);
            await avaldao.saveAval(avalId, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress });

            await assertRevert(
                avaldao.saveAval(avalId, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress }),
                errors.AVAL_ID_DUPLICADO);

            assert.equal((await avaldao.getAvalIds()).length, 1);
        });

        it('Registra cada aval por identificador y por dirección', async () => {
            const timestampCuotas = await futureCuotas(1);
            const id0 = new ObjectId().toString();
            const id1 = new ObjectId().toString();
            await avaldao.saveAval(id0, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress });
            await avaldao.saveAval(id1, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress });

            const address0 = await avaldao.getAvalAddress(id0);
            const address1 = await avaldao.getAvalAddress(id1);
            assert.notEqual(address0, address1);
            assert.equal(await (await Aval.at(address0)).id(), id0);
            assert.equal(await (await Aval.at(address1)).id(), id1);
            assert.equal(await avaldao.avalAddress(web3.utils.keccak256(id1)), address1);
            assert.isTrue(await avaldao.isAvalAddr(address0));
            assert.isTrue(await avaldao.isAvalAddr(address1));
            assert.isFalse(await avaldao.isAvalAddr(notAuthorized));
        });

        it('getAvalAddress devuelve address(0) para un identificador inexistente', async () => {
            assert.equal(
                await avaldao.getAvalAddress(new ObjectId().toString()),
                '0x0000000000000000000000000000000000000000');
        });

        it('transferFund falla si no la invoca un aval registrado', async () => {
            await assertRevert(
                avaldao.transferFund(RBTC, 1, notAuthorized, { from: notAuthorized }),
                errors.AUTH_FAILED);
        });

        it('Falla con menos de 4 participantes', async () => {
            const timestampCuotas = await futureCuotas(1);
            await assertRevert(
                saveAval(users.slice(0, 3), montoFiat, timestampCuotas),
                errors.AVAL_INVALID_USERS_LENGTH);
        });

        it('Falla con más de 4 participantes', async () => {
            const timestampCuotas = await futureCuotas(1);
            await assertRevert(
                saveAval([...users, notAuthorized], montoFiat, timestampCuotas),
                errors.AVAL_INVALID_USERS_LENGTH);
        });

        it('Falla sin participantes', async () => {
            const timestampCuotas = await futureCuotas(1);
            await assertRevert(
                saveAval([], montoFiat, timestampCuotas),
                errors.AVAL_INVALID_USERS_LENGTH);
        });

        it('Falla sin cuotas', async () => {
            await assertRevert(
                saveAval(users, montoFiat, []),
                errors.AVAL_CUOTAS_INVALIDAS);
        });

        it('Falla con cantidad impar de timestamps', async () => {
            const timestampCuotas = await futureCuotas(2);
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas.slice(0, 3)),
                errors.AVAL_CUOTAS_INVALIDAS);
        });

        it('Falla con más de 255 cuotas', async () => {
            const timestampCuotas = await futureCuotas(256);
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas),
                errors.AVAL_CUOTAS_INVALIDAS);
        });

        it('Falla con fecha de vencimiento pasada', async () => {
            const ahora = await latestTimestamp();
            const timestampCuotas = [toHex(ahora - sdays), toHex(ahora + sdays)];
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas),
                errors.AVAL_CUOTA_VENCIMIENTO_PASADO);
        });

        it('Falla con fecha de vencimiento igual al bloque actual', async () => {
            const vencimiento = (await latestTimestamp()) + 100;
            // El bloque que incluye la transacción tendrá exactamente la fecha de vencimiento.
            await bre.network.provider.send('evm_setNextBlockTimestamp', [vencimiento]);
            const timestampCuotas = [toHex(vencimiento), toHex(vencimiento + sdays)];
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas),
                errors.AVAL_CUOTA_VENCIMIENTO_PASADO);
        });

        it('Falla si alguna cuota posterior tiene vencimiento pasado', async () => {
            const timestampCuotas = await futureCuotas(2);
            const ahora = await latestTimestamp();
            timestampCuotas[2] = toHex(ahora - sdays);
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas),
                errors.AVAL_CUOTA_VENCIMIENTO_PASADO);
        });

        it('Falla con fecha de desbloqueo anterior al vencimiento', async () => {
            const ahora = await latestTimestamp();
            const timestampCuotas = [toHex(ahora + 10 * sdays), toHex(ahora + 9 * sdays)];
            await assertRevert(
                saveAval(users, montoFiat, timestampCuotas),
                errors.AVAL_CUOTA_DESBLOQUEO_ANTES_DE_VENCIMIENTO);
        });

        it('Crea el aval con fecha de desbloqueo igual al vencimiento', async () => {
            const vencimiento = (await latestTimestamp()) + 10 * sdays;
            await saveAval(users, montoFiat, [toHex(vencimiento), toHex(vencimiento)]);

            const avales = await getAvales(avaldao);
            assert.equal(avales.length, 1);
            assert.equal(avales[0].cuotas[0].timestampVencimiento, vencimiento);
            assert.equal(avales[0].cuotas[0].timestampDesbloqueo, vencimiento);
        });

        it('La última cuota absorbe el resto de la división del monto', async () => {
            // 1000 en 3 cuotas: 333 + 333 + 334.
            const monto = 1000;
            await saveAval(users, monto, await futureCuotas(3));

            const avales = await getAvales(avaldao);
            const montos = avales[0].cuotas.map(c => Number(c.montoFiat));
            assert.deepEqual(montos, [333, 333, 334]);
            assert.equal(montos.reduce((a, b) => a + b, 0), monto);
        });

        it('Las cuotas son iguales cuando el monto es múltiplo de la cantidad', async () => {
            await saveAval(users, montoFiat, await futureCuotas(6));

            const avales = await getAvales(avaldao);
            const montos = avales[0].cuotas.map(c => Number(c.montoFiat));
            assert.deepEqual(montos, Array(6).fill(montoFiat / 6));
        });
    });

    context('Desbloqueo de cuotas con reclamo', function () {

        const montoFiat = 60000;
        const AVAL_CUOTA_STATUS_GARANTIA_CANCELADA = 1;
        let users;
        let snapshotId;

        // El test avanza el tiempo de la red: se restaura para no afectar a los
        // tests siguientes, que construyen cuotas a partir de la hora real.
        beforeEach(async () => {
            users = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];
            snapshotId = await bre.network.provider.send('evm_snapshot', []);
        });

        afterEach(async () => {
            await bre.network.provider.send('evm_revert', [snapshotId]);
        });

        const newAvalVigente = async () => {
            const avalId = new ObjectId().toString();
            const { timestampCuotas } = _buildCuotas();
            await avaldao.saveAval(avalId, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress });

            const avalAddress = await avaldao.getAvalAddress(avalId);
            const aval = await Aval.at(avalAddress);
            const data = generateTypedData(VERSION, CHAIN_ID, avaldao.address, avalAddress, INFO_CID, users);
            const { signV, signR, signS } = signAval(data, getPrivateKeys(users));
            await aval.sign(signV, signR, signS, { from: avaldaoAddress });
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);
            return aval;
        };

        it('unlockFunds saltea el aval con reclamo y desbloquea el resto', async () => {
            const monto = web3.utils.toWei('1', 'ether');
            await fondoGarantiaVault.deposit(RBTC, monto, { from: deployerAddress, value: monto });

            const avalConReclamo = await newAvalVigente();
            const avalSinReclamo = await newAvalVigente();

            // Se avanza hasta después del desbloqueo de la primera cuota
            // (vencimiento a 7 días + 10 días de desbloqueo).
            await bre.network.provider.send('evm_increaseTime', [18 * sdays]);
            await bre.network.provider.send('evm_mine', []);

            await avalConReclamo.openReclamo({ from: comercianteAddress });
            assert.isTrue(await avalConReclamo.hasReclamoVigente());

            const receipt = await avaldao.unlockFunds({ from: avaldaoAddress });

            // El aval con reclamo no se desbloquea y se informa con UnlockFailed.
            const failed = receipt.logs.filter(l => l.event === 'UnlockFailed');
            assert.equal(failed.length, 1);
            assert.equal(failed[0].args.aval, avalConReclamo.address);
            const cuotaConReclamo = await avalConReclamo.getCuotaByNumero(1);
            assert.equal(cuotaConReclamo.status, AVAL_CUOTA_STATUS_PENDIENTE);

            // El aval sin reclamo desbloquea su primera cuota.
            const cuotaSinReclamo = await avalSinReclamo.getCuotaByNumero(1);
            assert.equal(cuotaSinReclamo.status, AVAL_CUOTA_STATUS_GARANTIA_CANCELADA);
            const cuota2SinReclamo = await avalSinReclamo.getCuotaByNumero(2);
            assert.equal(cuota2SinReclamo.status, AVAL_CUOTA_STATUS_PENDIENTE);
        });

        it('unlockFunds no emite UnlockFailed si todos los desbloqueos se ejecutan', async () => {
            const monto = web3.utils.toWei('1', 'ether');
            await fondoGarantiaVault.deposit(RBTC, monto, { from: deployerAddress, value: monto });

            const aval = await newAvalVigente();
            await bre.network.provider.send('evm_increaseTime', [18 * sdays]);
            await bre.network.provider.send('evm_mine', []);

            const receipt = await avaldao.unlockFunds({ from: avaldaoAddress });

            assert.equal(receipt.logs.filter(l => l.event === 'UnlockFailed').length, 0);
            const cuota = await aval.getCuotaByNumero(1);
            assert.equal(cuota.status, AVAL_CUOTA_STATUS_GARANTIA_CANCELADA);
        });
    });

    context('Ejecución de garantía', function () {

        const montoFiat = 60000; // 6 cuotas de 10000 centavos de USD.
        const montoCuotaFiat = montoFiat / nCuotas;
        const AVAL_CUOTA_STATUS_GARANTIA_EJECUTADA = 2;
        const AVAL_RECLAMO_STATUS_VIGENTE = 0;
        const AVAL_RECLAMO_STATUS_CERRADO = 1;
        let users;
        let snapshotId;

        // Los tests avanzan el tiempo de la red: se restaura para no afectar a
        // los tests siguientes, que construyen cuotas a partir de la hora real.
        beforeEach(async () => {
            users = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];
            snapshotId = await bre.network.provider.send('evm_snapshot', []);
            const monto = web3.utils.toWei('1', 'ether');
            await fondoGarantiaVault.deposit(RBTC, monto, { from: deployerAddress, value: monto });
        });

        afterEach(async () => {
            await bre.network.provider.send('evm_revert', [snapshotId]);
        });

        const newAval = async () => {
            const avalId = new ObjectId().toString();
            const { timestampCuotas } = _buildCuotas();
            await avaldao.saveAval(avalId, INFO_CID, users, montoFiat, timestampCuotas, { from: avaldaoAddress });
            const avalAddress = await avaldao.getAvalAddress(avalId);
            return Aval.at(avalAddress);
        };

        const newAvalVigente = async () => {
            const aval = await newAval();
            const data = generateTypedData(VERSION, CHAIN_ID, avaldao.address, aval.address, INFO_CID, users);
            const { signV, signR, signS } = signAval(data, getPrivateKeys(users));
            await aval.sign(signV, signR, signS, { from: avaldaoAddress });
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);
            return aval;
        };

        /**
         * Avanza el tiempo de la red `dias` días. Las cuotas vencen cada 7 días
         * a partir de la creación del aval.
         */
        const avanzarDias = async (dias) => {
            await bre.network.provider.send('evm_increaseTime', [dias * sdays]);
            await bre.network.provider.send('evm_mine', []);
        };

        const getBalance = async (address) => new BN(await bre.web3.eth.getBalance(address));

        /**
         * Cantidad de RBTC (wei) equivalente a `fiat` centavos de USD, según el
         * mismo exchange rate con el que el aval bloquea y transfiere fondos.
         */
        const fiatToRbtc = async (fiat) => {
            const provider = await ExchangeRateProvider.at(await fondoGarantiaVault.exchangeRateProvider());
            const rate = await provider.getExchangeRate(RBTC);
            return rate.mul(new BN(fiat));
        };

        const cuotaStatus = async (aval, numero) =>
            (await aval.getCuotaByNumero(numero)).status.toNumber();

        it('Ejecuta la garantía de la cuota vencida y transfiere su monto al comerciante', async () => {
            const aval = await newAvalVigente();
            // Vence la primera cuota (7 días) pero no la segunda (14 días).
            await avanzarDias(8);
            await aval.openReclamo({ from: comercianteAddress });

            const balanceComercianteAntes = await getBalance(comercianteAddress);
            const balanceAvalAntes = await getBalance(aval.address);

            const receipt = await aval.ejecutarGarantia({ from: solicitanteAddress });

            const montoCuota = await fiatToRbtc(montoCuotaFiat);
            const balanceComerciante = await getBalance(comercianteAddress);
            const balanceAval = await getBalance(aval.address);
            assert.equal(balanceComerciante.sub(balanceComercianteAntes).toString(), montoCuota.toString());
            assert.equal(balanceAvalAntes.sub(balanceAval).toString(), montoCuota.toString());

            const ejecutadas = receipt.logs.filter(l => l.event === 'CuotaGarantiaEjecutada');
            assert.equal(ejecutadas.length, 1);
            assert.equal(ejecutadas[0].args.numeroCuota.toNumber(), 1);

            assert.equal(await cuotaStatus(aval, 1), AVAL_CUOTA_STATUS_GARANTIA_EJECUTADA);
            for (let numero = 2; numero <= nCuotas; numero++) {
                assert.equal(await cuotaStatus(aval, numero), AVAL_CUOTA_STATUS_PENDIENTE);
            }
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);
        });

        it('Cierra el reclamo vigente al ejecutar la garantía', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);
            await aval.openReclamo({ from: comercianteAddress });
            assert.equal((await aval.reclamos(0)).status.toNumber(), AVAL_RECLAMO_STATUS_VIGENTE);

            const receipt = await aval.ejecutarGarantia({ from: solicitanteAddress });

            const cerrados = receipt.logs.filter(l => l.event === 'ReclamoClose');
            assert.equal(cerrados.length, 1);
            assert.equal(cerrados[0].args.numeroReclamo.toNumber(), 1);
            assert.isFalse(await aval.hasReclamoVigente());
            assert.equal((await aval.reclamos(0)).status.toNumber(), AVAL_RECLAMO_STATUS_CERRADO);
            assert.equal((await aval.getReclamosLength()).toNumber(), 1);
        });

        it('Ejecuta la garantía de todas las cuotas vencidas', async () => {
            const aval = await newAvalVigente();
            // Vencen la primera (7 días) y la segunda (14 días) cuota.
            await avanzarDias(15);
            await aval.openReclamo({ from: comercianteAddress });

            const balanceComercianteAntes = await getBalance(comercianteAddress);
            const receipt = await aval.ejecutarGarantia({ from: solicitanteAddress });

            const ejecutadas = receipt.logs
                .filter(l => l.event === 'CuotaGarantiaEjecutada')
                .map(l => l.args.numeroCuota.toNumber());
            assert.deepEqual(ejecutadas, [1, 2]);
            assert.equal(await cuotaStatus(aval, 1), AVAL_CUOTA_STATUS_GARANTIA_EJECUTADA);
            assert.equal(await cuotaStatus(aval, 2), AVAL_CUOTA_STATUS_GARANTIA_EJECUTADA);
            assert.equal(await cuotaStatus(aval, 3), AVAL_CUOTA_STATUS_PENDIENTE);

            const balanceComerciante = await getBalance(comercianteAddress);
            assert.equal(
                balanceComerciante.sub(balanceComercianteAntes).toString(),
                (await fiatToRbtc(2 * montoCuotaFiat)).toString());
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);
        });

        it('Finaliza el aval al ejecutar la garantía de todas las cuotas', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(nCuotas * 7 + 1);
            await aval.openReclamo({ from: comercianteAddress });
            const balanceComercianteAntes = await getBalance(comercianteAddress);

            await aval.ejecutarGarantia({ from: solicitanteAddress });

            for (let numero = 1; numero <= nCuotas; numero++) {
                assert.equal(await cuotaStatus(aval, numero), AVAL_CUOTA_STATUS_GARANTIA_EJECUTADA);
            }
            assert.isFalse(await aval.hasCuotaPendiente());
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_FINALIZADO);

            // Todo el monto bloqueado en el aval pasa al comerciante.
            assert.equal((await getBalance(aval.address)).toString(), '0');
            const balanceComerciante = await getBalance(comercianteAddress);
            assert.equal(
                balanceComerciante.sub(balanceComercianteAntes).toString(),
                (await fiatToRbtc(montoFiat)).toString());
        });

        it('Permite un nuevo reclamo y ejecución cuando vence otra cuota', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);
            await aval.openReclamo({ from: comercianteAddress });
            await aval.ejecutarGarantia({ from: solicitanteAddress });

            // El reclamo quedó cerrado: no se puede volver a ejecutar sin uno nuevo.
            await assertRevert(
                aval.ejecutarGarantia({ from: solicitanteAddress }),
                errors.AVAL_SIN_RECLAMO);

            // La segunda cuota todavía no venció.
            await assertRevert(
                aval.openReclamo({ from: comercianteAddress }),
                errors.AVAL_SIN_CUOTA_PENDIENTE_VENCIDA);

            await avanzarDias(7);
            await aval.openReclamo({ from: comercianteAddress });
            const receipt = await aval.ejecutarGarantia({ from: solicitanteAddress });

            const ejecutadas = receipt.logs
                .filter(l => l.event === 'CuotaGarantiaEjecutada')
                .map(l => l.args.numeroCuota.toNumber());
            assert.deepEqual(ejecutadas, [2]);
            assert.equal((await aval.getReclamosLength()).toNumber(), 2);
            assert.isFalse(await aval.hasReclamoVigente());
        });

        it('Falla sin reclamo vigente', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);

            await assertRevert(
                aval.ejecutarGarantia({ from: solicitanteAddress }),
                errors.AVAL_SIN_RECLAMO);
            assert.equal(await cuotaStatus(aval, 1), AVAL_CUOTA_STATUS_PENDIENTE);
        });

        it('Falla si no la invoca el solicitante', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);
            await aval.openReclamo({ from: comercianteAddress });

            for (const from of [avaldaoAddress, comercianteAddress, avaladoAddress, notAuthorized]) {
                await assertRevert(aval.ejecutarGarantia({ from }), errors.AUTH_FAILED);
            }
            assert.equal(await cuotaStatus(aval, 1), AVAL_CUOTA_STATUS_PENDIENTE);
            assert.isTrue(await aval.hasReclamoVigente());
        });

        it('Falla si el aval no está vigente', async () => {
            // Aval Aceptado, sin firmar.
            const aval = await newAval();
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_ACEPTADO);

            await assertRevert(
                aval.ejecutarGarantia({ from: solicitanteAddress }),
                errors.AVAL_INVALID_STATUS);
        });

        it('Falla si el aval está finalizado', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(nCuotas * 7 + 1);
            await aval.openReclamo({ from: comercianteAddress });
            await aval.ejecutarGarantia({ from: solicitanteAddress });
            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_FINALIZADO);

            await assertRevert(
                aval.ejecutarGarantia({ from: solicitanteAddress }),
                errors.AVAL_INVALID_STATUS);
            await assertRevert(
                aval.openReclamo({ from: comercianteAddress }),
                errors.AVAL_INVALID_STATUS);
        });

        it('El reclamo sólo puede abrirlo el comerciante', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);

            for (const from of [avaldaoAddress, solicitanteAddress, avaladoAddress, notAuthorized]) {
                await assertRevert(aval.openReclamo({ from }), errors.AUTH_FAILED);
            }
        });

        it('No se puede abrir un reclamo antes del vencimiento de una cuota', async () => {
            const aval = await newAvalVigente();

            await assertRevert(
                aval.openReclamo({ from: comercianteAddress }),
                errors.AVAL_SIN_CUOTA_PENDIENTE_VENCIDA);
        });

        it('No se puede abrir un segundo reclamo con uno vigente', async () => {
            const aval = await newAvalVigente();
            await avanzarDias(8);
            await aval.openReclamo({ from: comercianteAddress });

            await assertRevert(
                aval.openReclamo({ from: comercianteAddress }),
                errors.AVAL_CON_RECLAMO);
        });
    });

    context('Desbloqueo de cuotas', function () {
        //Reproducir el bug de que avales que no estan vigentes rompen unlockFunds
        it('Desbloqueo de cuotas', async () => {


            const montoFiat = 60000;
            const users = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];
            const { timestampCuotas } = _buildCuotas();

            // Fondo de garantía en RBTC, suficiente para cubrir el monto avalado.
            // 1 RBTC equivale a 84199,78 US$ y el aval es por 600,00 US$.
            await fondoGarantiaVault.deposit(RBTC, web3.utils.toWei('1', 'ether'), {
                from: deployerAddress,
                value: web3.utils.toWei('1', 'ether')
            });

            const aval0Id = new ObjectId().toString();

            await avaldao.saveAval(
                aval0Id,
                INFO_CID,
                users,
                montoFiat,
                timestampCuotas,
                { from: avaldaoAddress }
            );

            const aval1Id = new ObjectId().toString();

            await avaldao.saveAval(
                aval1Id,
                INFO_CID,
                users,
                montoFiat,
                timestampCuotas,
                { from: avaldaoAddress }
            );

            const avalesIds = await avaldao.getAvalIds();
            const index = avalesIds.indexOf(aval1Id);
            assert.notEqual(index, -1);

            const aval1Address = await avaldao.getAvalAddress(aval1Id);
            //console.log(avalAddress)

            const aval = await Aval.at(aval1Address);
            const data = generateTypedData(VERSION, CHAIN_ID, avaldao.address, aval1Address, INFO_CID, users);
            const privateKeys = getPrivateKeys(users);
            const { signV, signR, signS } = signAval(data, privateKeys);

            assert.equal(
                recoverTypedData(data, { v: signV[0], r: signR[0], s: signS[0] }),
                web3.utils.toChecksumAddress(avaldaoAddress));

            await aval.sign(signV, signR, signS, { from: avaldaoAddress });

            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);

            //El unlock falla porque el primer aval esta en estado ACEPTADO, ni siquiera llega al segundo
            await avaldao.unlockFunds(({ from: avaldaoAddress })); //ERROR_AVAL_INVALID_STATUS

            




        });





    });

    context('Firma de Avales', function () {

        const montoFiat = 60000;
        let users;

        beforeEach(async () => {
            users = [avaldaoAddress, solicitanteAddress, comercianteAddress, avaladoAddress];
        });

        /**
         * Crea un aval y devuelve el contrato Aval junto con su typed data,
         * listo para ser firmado.
         */
        const newAval = async () => {
            const avalId = new ObjectId().toString();
            const { timestampCuotas } = _buildCuotas();

            await avaldao.saveAval(
                avalId,
                INFO_CID,
                users,
                montoFiat,
                timestampCuotas,
                { from: avaldaoAddress }
            );

            const avalAddress = await avaldao.getAvalAddress(avalId);
            const aval = await Aval.at(avalAddress);
            // El typed data se firma sobre la dirección del Aval, no sobre su
            // identificador, y se verifica contra el proxy de Avaldao.
            const data = generateTypedData(VERSION, CHAIN_ID, avaldao.address, avalAddress, INFO_CID, users);

            return { aval, data };
        };

        /**
         * Fondea el fondo de garantía con RBTC suficiente para cubrir el aval.
         * 1 RBTC equivale a 84199,78 US$ y el aval es por 600,00 US$.
         */
        const fondearVault = async () => {
            const monto = web3.utils.toWei('1', 'ether');
            await fondoGarantiaVault.deposit(RBTC, monto, {
                from: deployerAddress,
                value: monto
            });
        };

        it('Firma de aval', async () => {

            await fondearVault();
            const { aval, data } = await newAval();

            // Buidler no implementa eth_signTypedData_v4, por lo que la firma se
            // realiza de manera local con las claves privadas de los firmantes.
            const { signV, signR, signS } = signAval(data, getPrivateKeys(users));

            // Cada firma debe recuperar la dirección del participante que le corresponde.
            for (let i = 0; i < users.length; i++) {
                assert.equal(
                    recoverTypedData(data, { v: signV[i], r: signR[i], s: signS[i] }),
                    web3.utils.toChecksumAddress(users[i]));
            }

            await aval.sign(signV, signR, signS, { from: avaldaoAddress });

            assert.equal((await aval.status()).toNumber(), AVAL_STATUS_VIGENTE);
        });

        it('Firma de aval con firmante inválido', async () => {

            await fondearVault();
            const { aval, data } = await newAval();

            // El avalado es reemplazado por una cuenta que no participa del aval.
            const firmantes = [avaldaoAddress, solicitanteAddress, comercianteAddress, notAuthorized];
            const { signV, signR, signS } = signAval(data, getPrivateKeys(firmantes));

            await assertRevert(
                aval.sign(signV, signR, signS, { from: avaldaoAddress }),
                errors.AVAL_INVALID_SIGN);
        });

        it('Firma de aval sin fondos suficientes', async () => {

            const { aval, data } = await newAval();

            const { signV, signR, signS } = signAval(data, getPrivateKeys(users));

            await assertRevert(
                aval.sign(signV, signR, signS, { from: avaldaoAddress }),
                errors.AVAL_FONDOS_INSUFICIENTES);
        });

        it('Firma de aval no autorizada', async () => {

            await fondearVault();
            const { aval, data } = await newAval();

            const { signV, signR, signS } = signAval(data, getPrivateKeys(users));

            // Sólo Avaldao puede enviar la transacción de firma.
            await assertRevert(
                aval.sign(signV, signR, signS, { from: solicitanteAddress }),
                errors.AUTH_FAILED);
        });
    });

    context('Fondo de garantía', function () {

        it('Fondo de garantía cero', async () => {

            const tokensBalanceFiatExpected = new BN('0');
            const tokensBalanceFiat = await fondoGarantiaVault.getTokensBalanceFiat();

            assert.equal(tokensBalanceFiat.toString(), tokensBalanceFiatExpected.toString());
        });
    });
})