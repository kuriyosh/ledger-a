// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IKycRegistry, AccountKind} from "./interfaces/IKycRegistry.sol";
import {ITravelRuleCompliance, TravelRuleAttestation} from "./interfaces/ITravelRuleCompliance.sol";
import {ExchangeRegistry} from "./ExchangeRegistry.sol";
import {ManagedCurrency} from "./ManagedCurrency.sol";
import {CurrencyRegistry} from "./CurrencyRegistry.sol";

interface IReceiveWithAuthorization {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

contract ExchangeExecutor is ERC2771Context, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Order {
        uint32 vaspId;
        address inventory;
        address payer;
        address recipient;
        address tokenIn;
        address tokenOut;
        bool exactOutput;
        uint256 amount;
        uint256 limit;
        uint64 deadline;
        bytes32 salt;
    }

    ExchangeRegistry public immutable market;
    IKycRegistry public immutable registry;
    ITravelRuleCompliance public immutable compliance;
    mapping(bytes32 orderHash => bool) public executed;

    event Exchanged(
        bytes32 indexed orderHash,
        address indexed inventory,
        address indexed payer,
        address recipient,
        uint32 vaspId,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut
    );
    error InvalidOrder();
    error InvalidRecipient();
    error InvalidApproval();
    error LimitExceeded();
    error IncorrectSettlement();

    constructor(ExchangeRegistry market_, ITravelRuleCompliance compliance_, address forwarder)
        ERC2771Context(forwarder)
    {
        market = market_;
        registry = market_.registry();
        compliance = compliance_;
    }

    function hashOrder(Order calldata order) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), order));
    }

    function exchange(Order calldata order, bytes calldata authorization) external nonReentrant {
        if (order.recipient != order.payer) revert InvalidRecipient();
        _execute(order, authorization, "");
    }

    function exchangeTransfer(Order calldata order, bytes calldata authorization, bytes calldata approval)
        external
        nonReentrant
    {
        if (order.recipient == order.payer) revert InvalidRecipient();
        _execute(order, authorization, approval);
    }

    function _customer(address account) private view returns (bool) {
        return registry.isHolder(account) && registry.kindOf(account) == AccountKind.CUSTOMER;
    }

    function _execute(Order calldata o, bytes calldata authorization, bytes memory approval) private {
        bytes32 digest = hashOrder(o);
        if (
            !isTrustedForwarder(msg.sender) || o.payer != _msgSender() || !_customer(o.payer) || executed[digest]
                || o.deadline < block.timestamp || o.limit == 0
        ) revert InvalidOrder();
        if (!_customer(o.recipient)) revert InvalidRecipient();
        (address inventory, uint256 amountIn, uint256 amountOut) =
            market.quote(o.vaspId, o.tokenIn, o.tokenOut, o.exactOutput, o.amount);
        if (o.inventory != inventory) revert InvalidOrder();
        if (o.exactOutput ? amountIn > o.limit : amountOut < o.limit) revert LimitExceeded();
        executed[digest] = true;

        _checkApproval(o, digest, amountOut, approval);
        _settle(o, amountIn, amountOut, digest, authorization);
    }

    function _settle(
        Order calldata o,
        uint256 amountIn,
        uint256 amountOut,
        bytes32 digest,
        bytes calldata authorization
    ) private {
        address inventory = o.inventory;
        _collect(o, amountIn, digest, authorization);
        IERC20 output = IERC20(o.tokenOut);
        uint256 beforeBalance = output.balanceOf(o.recipient);
        output.safeTransferFrom(inventory, o.recipient, amountOut);
        if (output.balanceOf(o.recipient) != beforeBalance + amountOut) revert IncorrectSettlement();
        emit Exchanged(digest, inventory, o.payer, o.recipient, o.vaspId, o.tokenIn, o.tokenOut, amountIn, amountOut);
    }

    function _checkApproval(Order calldata o, bytes32 digest, uint256 amountOut, bytes memory approval) private {
        if (compliance.requiresTravelRule(o.payer, o.recipient)) {
            if (approval.length == 0) revert InvalidApproval();
            (TravelRuleAttestation memory proof, bytes memory signature) =
                abi.decode(approval, (TravelRuleAttestation, bytes));
            compliance.consumeExchange(proof, signature, digest, o.payer, o.recipient, o.tokenOut, amountOut);
        } else if (approval.length != 0) {
            revert InvalidApproval();
        }
    }

    function _collect(Order calldata o, uint256 amount, bytes32 digest, bytes calldata auth) private {
        IERC20 token = IERC20(o.tokenIn);
        uint256 beforeBalance = token.balanceOf(o.inventory);
        if (market.currencies().currencies(o.tokenIn) == CurrencyRegistry.Kind.MANAGED) {
            if (auth.length != 32) revert InvalidApproval();
            ManagedCurrency(o.tokenIn)
                .transferWithChainHash(o.payer, o.inventory, amount, abi.decode(auth, (bytes32)), "");
        } else {
            // Only the payee can consume this authorization; revealing calldata must not allow a standalone debit.
            if (auth.length != 65) revert InvalidApproval();
            uint256 initial = token.balanceOf(address(this));
            IReceiveWithAuthorization(o.tokenIn)
                .receiveWithAuthorization(
                    o.payer,
                    address(this),
                    amount,
                    0,
                    o.deadline,
                    digest,
                    uint8(auth[64]),
                    bytes32(auth[:32]),
                    bytes32(auth[32:64])
                );
            token.safeTransfer(o.inventory, amount);
            if (token.balanceOf(address(this)) != initial) revert IncorrectSettlement();
        }
        if (token.balanceOf(o.inventory) != beforeBalance + amount) revert IncorrectSettlement();
    }
}
