pragma solidity ^0.4.24;
pragma experimental ABIEncoderV2;

import "@aragon/os/contracts/apps/AragonApp.sol";
import "@aragon/os/contracts/lib/math/SafeMath.sol";
import "./Constants.sol";
import "./Aval.sol";
import "./AvalFactory.sol";
import "./FondoGarantiaVault.sol";

/**
 * @title Avaldao
 * @author ACDI
 * @notice Contrato de Avaldao.
 */
contract Avaldao is AragonApp, Constants {
    using SafeMath for uint256;
    
    string[] private avalesIds;
    Aval[] private avales;
    FondoGarantiaVault public vault;
    bytes32 public DOMAIN_SEPARATOR;
    /// @dev Indica si una dirección corresponde a un Aval registrado.
    mapping(address => bool) public isAvalAddr;
    /// @dev Dirección del Aval por keccak256 de su identificador.
    mapping(bytes32 => address) public avalAddress;

    event SaveAval(string id);
    event UnlockFailed(address aval);

    /**
     * @notice solo un Aval registrado tiene acceso.
     */
    modifier onlyByAval() {
        require(isAvalAddr[msg.sender], ERROR_AUTH_FAILED);
        _;
    }

    /**
     * @notice Inicializa el Avaldao App con el Vault `_vault`.
     * @param _vault Address del Vault con los fondos de garantía general.
     * @param _version versión del smart contract.
     * @param _chainId identificador de la red.
     * @param _proxyAddress dirección del smart contract (proxy Aragon).
     */
    function initialize(
        FondoGarantiaVault _vault,
        string _name,
        string _version,
        uint256 _chainId,
        address _proxyAddress
    ) external onlyInit {
        require(isContract(_vault), ERROR_VAULT_NOT_CONTRACT);
        vault = _vault;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256(bytes(_name)),
                keccak256(bytes(_version)),
                _chainId,
                _proxyAddress
            )
        );
        initialized();
    }
    /**
     * @notice Crea un aval. Quien envía la transacción es Avaldao.
     * @dev El identificador del aval debe ser único.
     * @param _id identidicador del aval.
     * @param _infoCid Content ID de la información (JSON) del aval. IPFS Cid.
     * @param _users direcciones con los participantes del aval. 0: Avaldao, 1: Solicitante, 2: Comerciante, 3: Avalado
     * @param _montoFiat monto FIAT del aval medido en centavos de USD.
     * @param _timestampCuotas timestamps con las fechas de las cuotas medidas en segundos. El número requiere 4 bytes.
     */
    function saveAval(
        string _id,
        string _infoCid,
        address[] _users,
        uint256 _montoFiat,
        bytes4[] _timestampCuotas
    ) public auth(AVALDAO_ROLE) {
        // Se valida antes de acceder a _users[0]: en 0.4.24 un índice fuera de
        // rango ejecuta INVALID y consume todo el gas, sin mensaje de error.
        require(_users.length == 4, ERROR_AVAL_INVALID_USERS_LENGTH);

        // El sender debe ser Avaldao del aval.
        require(_users[0] == msg.sender, ERROR_AUTH_FAILED);

        // El identificador del aval debe ser único.
        bytes32 idHash = keccak256(bytes(_id));
        require(avalAddress[idHash] == address(0), ERROR_AVAL_ID_DUPLICADO);

        // Cada cuota se compone por un par de fecha de vencimiento y desbloqueo.
        // Debe haber al menos una cuota, la cantidad de timestamps debe ser par
        // y la cantidad de cuotas debe caber en un uint8 (número de cuota).
        require(
            _timestampCuotas.length > 0 &&
                _timestampCuotas.length % 2 == 0 &&
                _timestampCuotas.length <= 2 * uint256(uint8(-1)),
            ERROR_AVAL_CUOTAS_INVALIDAS
        );
        uint8 cuotasCantidad = uint8(_timestampCuotas.length.div(2));

        Aval aval = AvalFactory.deploy(_id, _infoCid, _users, _montoFiat);

        // Establecimiento de cuotas.
        // La última cuota absorbe el resto de la división, así la suma de las
        // cuotas es igual al monto del aval y no quedan fondos bloqueados en el
        // Aval una vez desbloqueadas todas las cuotas.
        uint256 montoFiatCuota = _montoFiat.div(cuotasCantidad);
        uint256 montoFiatUltimaCuota = _montoFiat.sub(
            montoFiatCuota.mul(cuotasCantidad - 1)
        );
        for (uint8 i = 0; i < cuotasCantidad; i++) {
            aval.addCuota(
                i == cuotasCantidad - 1 ? montoFiatUltimaCuota : montoFiatCuota,
                uint32(_timestampCuotas[i * 2]), // Timestamp con la fecha de vencimiento.
                uint32(_timestampCuotas[i * 2 + 1]) // Timestamp con la fecha de desbloqueo.
            );
        }

        avalesIds.push(_id);
        avales.push(aval);
        isAvalAddr[address(aval)] = true;
        avalAddress[idHash] = address(aval);
        emit SaveAval(_id);
    }

    /**
     * @notice transfiere `_amount` `_token` al `_aval` desde el fondo de garantía.
     * @param _token token a transferir.
     * @param _amount cantidad del token a transferir.
     * @param _aval aval al cual se transfiere el token.
     */
    function transferFund(
        address _token,
        uint256 _amount,
        Aval _aval
    ) public onlyByAval {
        vault.transfer(_token, address(_aval), _amount);
    }

    /**
     * @notice desbloquea los fondos de los avales equivalentes a una cuota. Los fondos son retornados al fondo de garantía general.
     * @dev ejecución automática cada cierto período.
     * Si el desbloqueo de un aval revierte (por ejemplo, porque tiene un reclamo vigente),
     * se emite `UnlockFailed` y se continúa con el resto de los avales.
     */
    function unlockFunds() external auth(AVALDAO_ROLE) {
        for (uint256 i = 0; i < avales.length; i++) {
            Aval aval = avales[i];
            if (aval.status() == Aval.Status.Vigente) {
                // Solidity 0.4.24 no tiene try/catch: la llamada de bajo nivel
                // devuelve false si unlockFundAuto revierte, sin revertir esta transacción.
                bool success = address(aval).call(
                    abi.encodeWithSelector(aval.unlockFundAuto.selector)
                );
                if (!success) {
                    emit UnlockFailed(address(aval));
                }
            }
        }
    }

   /**
     * @notice desbloquea los fondos correspondientes a una cuota liberable del aval especificado.
     * @param _aval address del Aval cuyos fondos se desean desbloquear.
     */
    function unlockAvalFunds(address _aval) external auth(AVALDAO_ROLE) {
        require(isAvalAddr[_aval], ERROR_AUTH_FAILED);
        Aval(_aval).unlockFundAuto();
    }

    // Getters functions

    /**
     * @notice Obtiene todos los identificadores de Avales.
     * @return Arreglo con todos los identificadores de Avales.
     */
    function getAvalIds() external view returns (string[]) {
        return avalesIds;
    }

    /**
     * @notice Obtiene el address del Aval cuyo identificador coincide con `_id`.
     * @return Address del Aval, o address(0) si no existe un aval con ese identificador.
     */
    function getAvalAddress(string _id) external view returns (address) {
        return avalAddress[keccak256(bytes(_id))];
    }

    // Internal functions
}
