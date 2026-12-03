// Por versión de Solidity (0.4.24), el placeholder de la libraría aún se arma
// con el nombre y no el hash.
// En la versión 0.5.0 este mecanismo se reemplaza por el hash del nombre de la librería.
// https://github.com/ethereum/solidity/blob/develop/Changelog.md#050-2018-11-13
// Commandline interface: Use hash of library name for link placeholder instead of name itself.
const AVAL_LIB_PLACEHOLDER = '__contracts/AvalLib.sol:AvalLib_________';

const linkLib = async (lib, destination, libPlaceholder) => {
  let libAddr = lib.address.replace('0x', '').toLowerCase()
  destination.bytecode = destination.bytecode.replace(new RegExp(libPlaceholder, 'g'), libAddr)
}

/**
 * Despliega la librería AvalFactory y la enlaza en el artifact de Avaldao.
 * Debe llamarse antes de Avaldao.new().
 * buidler-truffle5 sólo admite enlazar por instancia: lee las linkReferences del
 * artifact y resuelve el placeholder de 0.4.24 ('__contracts/AvalFactory.sol:AvalFactor__').
 * Además, no permite enlazar dos veces la misma librería en el mismo artifact.
 * Cada artifacts.require() devuelve una abstracción nueva: hay que enlazar la misma
 * abstracción de Avaldao con la que después se llama a .new().
 * @param artifacts artifacts de buidler-truffle5.
 * @param Avaldao abstracción de Avaldao (artifacts.require('Avaldao')) a enlazar.
 * @param from cuenta que despliega la librería.
 * @returns instancia desplegada de AvalFactory.
 */
const deployAndLinkAvalFactory = async (artifacts, Avaldao, from) => {
  const AvalFactory = artifacts.require('AvalFactory');
  const avalFactory = await AvalFactory.new({ from });
  Avaldao.link(avalFactory);
  return avalFactory;
}

module.exports = {
  linkLib,
  deployAndLinkAvalFactory,
  AVAL_LIB_PLACEHOLDER
}
