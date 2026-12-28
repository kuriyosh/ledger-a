// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Proxy} from "@openzeppelin/contracts/proxy/Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";

contract FeeOracleFixture {
    function getL1Fee(bytes calldata) external pure returns (uint256) {
        return 1000;
    }
}

contract RegistryPredeploy is Proxy {
    function upgrade(address implementation, bytes calldata init) external {
        require(msg.sender == 0x4200000000000000000000000000000000000018);
        ERC1967Utils.upgradeToAndCall(implementation, init);
    }

    function _implementation() internal view override returns (address) {
        return ERC1967Utils.getImplementation();
    }
}

contract ProxyAdminFixture {
    address public owner;

    function upgradeAndCall(RegistryPredeploy target, address implementation, bytes calldata init) external {
        require(msg.sender == owner);
        target.upgrade(implementation, init);
    }

    function transferOwnership(address next) external {
        require(msg.sender == owner);
        owner = next;
    }
}
