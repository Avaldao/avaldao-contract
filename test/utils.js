const ethUtil = require('ethereumjs-util');
const abi = require('ethereumjs-abi');

const AVAL_CUOTA_STATUS_PENDIENTE = 0;

const now = Math.trunc(new Date().getTime() / 1000);
const sdays = 24 * 60 * 60;
const plusDays = (start, days) => start + days * sdays;


function buildCuotas(installmentsAmount, installmentDuration) {
  const cuotas = [];

  for (let i = 1; i <= installmentsAmount; i++) {
    // El vencimiento debe ser futuro: la primera cuota vence un período
    // después de ahora, igual que en la dApp.
    const vencimiento = now + (i * installmentDuration);
    const cuota = {
      numero: i,
      montoFiat: 10000,
      timestampVencimiento: vencimiento,
      timestampDesbloqueo: plusDays(vencimiento, 10),
      status: AVAL_CUOTA_STATUS_PENDIENTE
    };
    cuotas.push(cuota);
  }

  const timestampCuotas = [];
  for (let i = 0; i < cuotas.length; i++) {
    const cuota = cuotas[i];
    timestampCuotas.push(web3.utils.numberToHex(cuota.timestampVencimiento));
    timestampCuotas.push(web3.utils.numberToHex(cuota.timestampDesbloqueo));
  }
  return { cuotas, timestampCuotas };
}


/**
 * Arma el typed data EIP-712 que firman los participantes de un aval.
 * Debe mantenerse en sincronía con AVAL_SIGNABLE_TYPEHASH de Aval.sol.
 *
 * @param verifyingContract dirección del proxy de Avaldao, sobre la que se
 *                          calculó el DOMAIN_SEPARATOR.
 * @param avalAddress dirección del contrato Aval que se está firmando.
 */
function generateTypedData(VERSION, CHAIN_ID, verifyingContract, avalAddress, infoCid, users) {
  const [
    avaldaoAddress,
    solicitanteAddress,
    comercianteAddress,
    avaladoAddress
  ] = users;

  const typedData = {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' }
      ],
      AvalSignable: [
        { name: 'aval', type: 'address' },
        { name: 'infoCid', type: 'string' },
        { name: 'avaldao', type: 'address' },
        { name: 'solicitante', type: 'address' },
        { name: 'comerciante', type: 'address' },
        { name: 'avalado', type: 'address' }
      ]
    },
    primaryType: 'AvalSignable',
    domain: {
      name: 'Avaldao',
      version: VERSION,
      chainId: CHAIN_ID,
      verifyingContract: verifyingContract
    },
    message: {
      aval: avalAddress,
      infoCid: infoCid,
      avaldao: avaldaoAddress,
      solicitante: solicitanteAddress,
      comerciante: comercianteAddress,
      avalado: avaladoAddress
    }
  };

  const data = JSON.stringify(typedData);

  return data;
}

/**
 * Codifica un tipo de EIP-712, por ejemplo:
 * "AvalSignable(address aval,string infoCid,address avaldao,...)".
 * No contempla tipos anidados: los typed data de Avaldao son planos.
 */
function encodeType(types, primaryType) {
  const args = types[primaryType]
    .map(field => `${field.type} ${field.name}`)
    .join(',');
  return `${primaryType}(${args})`;
}

function typeHash(types, primaryType) {
  return ethUtil.keccak256(Buffer.from(encodeType(types, primaryType)));
}

/**
 * hashStruct(s) = keccak256(typeHash ‖ encodeData(s)), según EIP-712.
 * Los campos string se codifican como el keccak256 de su contenido.
 */
function hashStruct(types, primaryType, data) {
  const encTypes = ['bytes32'];
  const encValues = [typeHash(types, primaryType)];

  for (const field of types[primaryType]) {
    let value = data[field.name];
    if (field.type === 'string' || field.type === 'bytes') {
      encTypes.push('bytes32');
      encValues.push(ethUtil.keccak256(Buffer.from(value)));
    } else {
      encTypes.push(field.type);
      encValues.push(value);
    }
  }

  return ethUtil.keccak256(abi.rawEncode(encTypes, encValues));
}

/**
 * Calcula el digest EIP-712 (0x1901 ‖ domainSeparator ‖ hashStruct) que el
 * contrato Aval reconstruye internamente antes de hacer ecrecover.
 *
 * @param data typed data como JSON string o como objeto, tal como lo devuelve
 *             generateTypedData.
 */
function getTypedDataHash(data) {
  const typedData = typeof data === 'string' ? JSON.parse(data) : data;
  return ethUtil.keccak256(
    Buffer.concat([
      Buffer.from('1901', 'hex'),
      hashStruct(typedData.types, 'EIP712Domain', typedData.domain),
      hashStruct(typedData.types, typedData.primaryType, typedData.message)
    ])
  );
}

/**
 * Firma un typed data EIP-712 con una clave privada local, sin depender del
 * provider (Buidler no implementa eth_signTypedData_v4).
 *
 * @param data typed data como JSON string u objeto.
 * @param privateKey clave privada del firmante, con o sin prefijo 0x.
 * @return { v, r, s, signature } listos para el método sign del Aval.
 */
function signTypedData(data, privateKey) {
  const key = Buffer.from(privateKey.replace(/^0x/, ''), 'hex');
  const signature = ethUtil.ecsign(getTypedDataHash(data), key);
  return {
    v: signature.v,
    r: ethUtil.bufferToHex(signature.r),
    s: ethUtil.bufferToHex(signature.s),
    signature: ethUtil.bufferToHex(
      Buffer.concat([signature.r, signature.s, Buffer.from([signature.v])])
    )
  };
}

/**
 * Dirección que recupera una firma, útil para asserts en los tests.
 */
function recoverTypedData(data, { v, r, s }) {
  const publicKey = ethUtil.ecrecover(
    getTypedDataHash(data),
    v,
    ethUtil.toBuffer(r),
    ethUtil.toBuffer(s)
  );
  return ethUtil.toChecksumAddress(
    ethUtil.bufferToHex(ethUtil.pubToAddress(publicKey))
  );
}

/**
 * Firma el typed data con los 4 participantes y arma los arrays que espera
 * Aval.sign(uint8[] v, bytes32[] r, bytes32[] s).
 *
 * @param privateKeys claves privadas en el orden
 *                    [avaldao, solicitante, comerciante, avalado].
 */
function signAval(data, privateKeys) {
  const signs = privateKeys.map(key => signTypedData(data, key));
  return {
    signV: signs.map(sign => sign.v),
    signR: signs.map(sign => sign.r),
    signS: signs.map(sign => sign.s)
  };
}



module.exports = {
  buildCuotas,
  generateTypedData,
  getTypedDataHash,
  signTypedData,
  recoverTypedData,
  signAval
};
