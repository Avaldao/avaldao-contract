/**
 * Obtención del motivo de reversión de una transacción.
 *
 * Solidity 0.4.24 codifica el mensaje de require(cond, "ERROR_X") como una
 * llamada a Error(string) (selector 0x08c379a0), disponible desde 0.4.22. RSK
 * lo devuelve en eth_call tanto en el texto del error como en el campo `data`
 * de la respuesta JSON-RPC:
 *
 *   {"error":{"code":-32015,
 *             "message":"VM Exception while processing transaction: revert APP_AUTH_FAILED",
 *             "data":"0x08c379a0...4150505f415554485f4641494c4544..."}}
 *
 * Verificado contra https://public-node.testnet.rsk.co.
 *
 * Una transacción ya minada no conserva el motivo: sólo queda status 0 en el
 * receipt. Para recuperarlo hay que reejecutarla con eth_call sobre el bloque
 * en que se minó (simulate), lo que requiere un nodo con estado de archivo para
 * bloques viejos.
 */

// Selector de Error(string), el revert con motivo de Solidity.
const ERROR_STRING_SELECTOR = '0x08c379a0';

/**
 * Extrae el motivo de reversión de un error lanzado por web3 o truffle.
 *
 * Devuelve null si el error no corresponde a una reversión con motivo.
 */
function getRevertReason(error) {
    if (!error) return null;

    // 1. Data ABI-encodeada, que es la fuente más confiable.
    const data = findRevertData(error);
    if (data) {
        return decodeRevertData(data);
    }

    // 2. Mensaje de texto del nodo, como respaldo.
    const message = error.message || String(error);
    const match = message.match(/revert:?\s*([A-Za-z0-9_]+)/);
    return match ? match[1] : null;
}

/**
 * Ejecuta una llamada con eth_call para conocer si revertiría y por qué, sin
 * emitir ninguna transacción ni gastar gas.
 *
 * @param tx objeto con from, to, data y, opcionalmente, value.
 * @return null si la llamada no revierte; el motivo (o 'revert' sin motivo) si
 *         revierte.
 */
async function simulate(tx) {
    try {
        await web3.eth.call(tx);
        return null;
    } catch (error) {
        return getRevertReason(error) || 'revert (sin motivo)';
    }
}

/**
 * Busca la data del revert en las distintas formas en que la exponen web3 y
 * los providers: como campo propio, dentro de un error anidado o embebida como
 * JSON en el texto del mensaje.
 */
function findRevertData(error) {
    const candidatos = [error.data, error.error && error.error.data];
    for (const candidato of candidatos) {
        if (typeof candidato === 'string' && candidato.startsWith(ERROR_STRING_SELECTOR)) {
            return candidato;
        }
        // Algunos providers anidan { <txHash>: { return: '0x08c379a0...' } }.
        if (candidato && typeof candidato === 'object') {
            for (const valor of Object.values(candidato)) {
                const anidado = valor && (valor.return || valor.data);
                if (typeof anidado === 'string' && anidado.startsWith(ERROR_STRING_SELECTOR)) {
                    return anidado;
                }
            }
        }
    }
    const match = (error.message || '').match(/0x08c379a0[0-9a-fA-F]*/);
    return match ? match[0] : null;
}

/**
 * Decodifica la data de un revert con motivo: selector de Error(string)
 * seguido de un string ABI-encodeado.
 */
function decodeRevertData(data) {
    try {
        return web3.eth.abi.decodeParameter(
            'string', '0x' + data.substring(ERROR_STRING_SELECTOR.length));
    } catch (error) {
        return null;
    }
}

module.exports = {
    getRevertReason,
    simulate
};
