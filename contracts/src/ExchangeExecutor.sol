// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IKycRegistry, AccountKind} from "./interfaces/IKycRegistry.sol";
import {ExchangeRegistry} from "./ExchangeRegistry.sol";
import {ContractRegistry} from "./ContractRegistry.sol";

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
        address inventory; // TODO
        address payer; // 支払い者
        address recipient; // 受け取り社
        address tokenIn; // JPYLA(コントラクトアドレス)
        address tokenOut; // USDLA(コントラクトアドレス)
        bool exactOutput;
        uint256 amount; // 数量
        uint256 limit; //
        uint64 deadline; //
        bytes32 salt;
    }

    ExchangeRegistry public immutable market;
    IKycRegistry public immutable registry;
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

    constructor(ExchangeRegistry market_, address forwarder) ERC2771Context(forwarder) {
        market = market_;
        registry = market_.registry();
    }

    // 外部通貨の支払承認を別の注文に流用できないよう、注文ハッシュを承認の nonce にも使う。
    function hashOrder(Order calldata order) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), order));
    }

    function exchange(Order calldata order, bytes calldata authorization) external nonReentrant {
        if (order.recipient != order.payer) revert InvalidRecipient();
        _execute(order, authorization);
    }

    function exchangeTransfer(Order calldata order, bytes calldata authorization) external nonReentrant {
        if (order.recipient == order.payer) revert InvalidRecipient();
        _execute(order, authorization);
    }

    function _customer(address account) private view returns (bool) {
        return registry.kindOf(account) == AccountKind.CUSTOMER;
    }

    // 見積もり後にレートや在庫口座が変わり得るため、決済直前に署名済みの条件と照合する。
    function _execute(Order calldata o, bytes calldata authorization) private {
        bytes32 digest = hashOrder(o);
        if (
            !isTrustedForwarder(msg.sender) || o.payer != _msgSender() || !_customer(o.payer) || executed[digest]
                || o.deadline < block.timestamp || o.limit == 0
        ) revert InvalidOrder();
        if (o.recipient != o.payer && !_customer(o.recipient)) revert InvalidRecipient();
        (address inventory, uint256 amountIn, uint256 amountOut) =
            market.quote(o.vaspId, o.tokenIn, o.tokenOut, o.exactOutput, o.amount);
        if (o.inventory != inventory) revert InvalidOrder();
        if (o.exactOutput ? amountIn > o.limit : amountOut < o.limit) revert LimitExceeded();
        // A cross-VASP recipient approves a specific payout, even when the rate improves.
        if (!o.exactOutput && amountOut != o.limit && registry.vaspOf(o.payer) != registry.vaspOf(o.recipient)) {
            revert LimitExceeded();
        }
        executed[digest] = true;

        _settle(o, amountIn, amountOut, digest, authorization);
    }

    // 送金が成功しても手数料などで着金額が不足し得るため、受取人の残高差で判定する。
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

    function _collect(Order calldata o, uint256 amount, bytes32 digest, bytes calldata auth) private {
        IERC20 token = IERC20(o.tokenIn);
        uint256 beforeBalance = token.balanceOf(o.inventory);
        if (market.contractRegistry().currencyKind(o.tokenIn) == ContractRegistry.Kind.MANAGED_CURRENCY) {
            if (auth.length != 0) revert InvalidApproval();
            token.safeTransferFrom(o.payer, o.inventory, amount);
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
