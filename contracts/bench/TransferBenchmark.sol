// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {ManagedCurrency} from "../src/ManagedCurrency.sol";
import {TravelRuleCompliance} from "../src/TravelRuleCompliance.sol";
import {AccountKind, IKycRegistry} from "../src/interfaces/IKycRegistry.sol";

contract BenchmarkVasp {
    function register(KycRegistry registry, address customer) external {
        registry.registerAccount(customer, AccountKind.CUSTOMER, 0);
    }
}

contract BenchmarkForwarder is LedgerForwarder {
    constructor(address registry_) LedgerForwarder(registry_,address(0)) {}

    function _requireGateway() internal view override {
        if(registry.kindOf(msg.sender) != AccountKind.RELAYER) revert UnauthorizedGateway();
    }
}

contract TransferBenchmark {
    LedgerForwarder public immutable forwarder;
    ManagedCurrency public immutable token;
    TravelRuleCompliance public immutable compliance;

    constructor(
        address[] memory senders,
        address[] memory relayers,
        address recipient,
        address signer,
        uint256 amount
    ) {
        require(senders.length == relayers.length && amount % senders.length == 0);
        KycRegistry registry = KycRegistry(
            address(
                new ERC1967Proxy(address(new KycRegistry(address(0))), abi.encodeCall(IKycRegistry.initialize, (address(this))))
            )
        );
        BenchmarkVasp receiver = new BenchmarkVasp();
        registry.registerVasp(1, address(this), address(this), "A", "", 1);
        registry.registerVasp(2, address(receiver), signer, "B", "", 1);
        for (uint256 i; i < senders.length; ++i) {
            registry.registerOperatorAccount(relayers[i], 1, AccountKind.RELAYER);
            registry.registerAccount(senders[i], AccountKind.CUSTOMER, 0);
        }
        receiver.register(registry, recipient);
        registry.enableEnforcement();

        forwarder = new BenchmarkForwarder(address(registry));
        compliance = new TravelRuleCompliance(address(registry), address(this));
        token = new ManagedCurrency(
            "Test Yen", "tJPY", address(registry), address(compliance), address(forwarder), address(this)
        );
        compliance.bindToken(address(token));
        token.addAgent(address(this));
        for (uint256 i; i < senders.length; ++i) {
            token.mint(senders[i], amount / senders.length);
        }
    }
}
