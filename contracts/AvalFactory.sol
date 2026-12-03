pragma solidity ^0.4.24;
import "./Aval.sol";

library AvalFactory {
     function deploy(
        string _id,
        string _infoCid,
        address[] _users,
        uint256 _amount
    ) external returns (Aval aval) {
        aval = new Aval(_id, _infoCid, _users, _amount);
    }
}