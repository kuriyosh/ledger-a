// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {CustomerAccount} from "./CustomerAccount.sol";
import {IKycRegistry, AccountStatus} from "./interfaces/IKycRegistry.sol";

contract LedgerForwarder is EIP712 {
    struct ForwardRequestData {
        address from;
        address to;
        uint256 value;
        uint256 gas;
        bytes32 prevChainHash;
        bytes16 requestId;
        uint48 deadline;
        bytes data;
        bytes signature;
    }

    bytes32 private constant REQUEST_TYPEHASH = keccak256(
        "ForwardRequest(address from,address to,uint256 value,uint256 gas,bytes32 prevChainHash,bytes16 requestId,uint48 deadline,bytes data)"
    );
    bytes32 private constant BATCH_TYPEHASH = keccak256("ForwardBatch(address from,bytes32 requestsHash)");

    IKycRegistry public immutable registry;
    address public immutable gateway;
    mapping(address signer => bytes32) public chainHashes;

    error SignerNotAllowed(address signer);
    error UnauthorizedGateway();
    error InvalidSignature();
    error InvalidChainHash(bytes32 expected, bytes32 provided);
    error InvalidRequest();
    error ExpiredRequest(uint48 deadline);
    error UntrustedTarget(address target);
    error InsufficientGas();

    event ChainHashUpdated(
        address indexed signer, bytes32 indexed prevChainHash, bytes16 indexed requestId, bytes32 chainHash
    );

    constructor(address registry_, address gateway_) EIP712("ledgerA Forwarder", "2") {
        registry = IKycRegistry(registry_);
        gateway = gateway_;
    }

    function _requireGateway() internal view virtual {
        if (msg.sender != gateway) revert UnauthorizedGateway();
    }

    function hashRequest(ForwardRequestData calldata request) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    REQUEST_TYPEHASH,
                    request.from,
                    request.to,
                    request.value,
                    request.gas,
                    request.prevChainHash,
                    request.requestId,
                    request.deadline,
                    keccak256(request.data)
                )
            )
        );
    }

    function _trusted(address target) private view returns (bool) {
        (bool ok, bytes memory result) =
            target.staticcall(abi.encodeCall(ERC2771Context.isTrustedForwarder, (address(this))));
        return ok && result.length >= 32 && abi.decode(result, (uint256)) == 1;
    }

    function _eligible(ForwardRequestData calldata request) private view returns (bool) {
        if (request.to == address(0)) {
            return request.gas == 0 && request.data.length == 0
                && registry.getAccount(request.from).status != AccountStatus.NONE;
        }
        return registry.isActive(request.from);
    }

    function _signed(ForwardRequestData calldata request, bytes32 digest) private view returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, request.signature);
        address key = registry.customerSigner(request.from);
        return err == ECDSA.RecoverError.NoError && signer == (key == address(0) ? request.from : key);
    }

    function verify(ForwardRequestData calldata request) external view returns (bool) {
        return request.value == 0 && request.requestId != 0 && request.deadline >= block.timestamp
            && request.prevChainHash == chainHashes[request.from] && _eligible(request)
            && (request.to == address(0) || _trusted(request.to)) && _signed(request, hashRequest(request));
    }

    function _advance(ForwardRequestData calldata request, bytes32 digest) private {
        if (request.value != 0 || request.requestId == 0) revert InvalidRequest();
        if (request.deadline < block.timestamp) revert ExpiredRequest(request.deadline);
        if (!_eligible(request)) revert SignerNotAllowed(request.from); // kyc ステータスチェック
        bytes32 expected = chainHashes[request.from];
        if (request.prevChainHash != expected) revert InvalidChainHash(expected, request.prevChainHash); // チェーンハッシュの更新
        if (!_signed(request, digest)) revert InvalidSignature(); // 署名の正当性
        chainHashes[request.from] = digest;
    }

    function _call(ForwardRequestData calldata request) private {
        address target = request.to;
        if (!_trusted(target)) revert UntrustedTarget(target);
        bytes memory input;
        if (registry.customerSigner(request.from) != address(0)) {
            input = abi.encodeCall(CustomerAccount.spend, (target, request.data));
            target = request.from;
        } else {
            input = abi.encodePacked(request.data, request.from);
        }
        uint256 gasLimit = request.gas;
        // A relayer must not be able to silently reduce the signed gas budget under EIP-150.
        assembly ("memory-safe") {
            // 外部コントラクトを呼び出し
            let ok := call(gasLimit, target, 0, add(input, 32), mload(input), 0, 0)
            if iszero(ok) {
                let p := mload(0x40)
                returndatacopy(p, 0, returndatasize())
                revert(p, returndatasize())
            }
        }
        if (gasleft() < gasLimit / 63) revert InsufficientGas();
    }

    function _emit(ForwardRequestData calldata request) private {
        emit ChainHashUpdated(request.from, request.prevChainHash, request.requestId, chainHashes[request.from]);
    }

    function execute(ForwardRequestData calldata request) external {
        _requireGateway(); // gateway からのアクセスのみ許可
        _advance(request, hashRequest(request)); //
        // The zero target is reserved for a signed, asset-free invalidation.
        if (request.to != address(0)) _call(request);
        _emit(request);
    }

    function hashBatch(ForwardRequestData[] calldata requests, address signer) public view returns (bytes32) {
        bytes32[] memory digests = new bytes32[](requests.length);
        for (uint256 i; i < requests.length; ++i) digests[i] = hashRequest(requests[i]);
        return _hashTypedDataV4(keccak256(abi.encode(BATCH_TYPEHASH, signer, keccak256(abi.encodePacked(digests)))));
    }

    function executeAll(ForwardRequestData[] calldata requests) external {
        _requireGateway();
        if (requests.length < 2 || requests.length > 4) revert InvalidRequest();
        // The temporary allowance and its reset must not be executable outside the signed batch.
        for (uint256 i; i < requests.length; ++i) {
            ForwardRequestData calldata r = requests[i];
            if (
                r.value != 0 || r.to == address(0) || r.requestId != requests[0].requestId
                    || r.deadline != requests[0].deadline
            ) revert InvalidRequest();
            uint256 first;
            while (requests[first].from != r.from) ++first;
            if (first == i) {
                // A customer spend already includes approval and cleanup; one order must consume one head.
                if (registry.customerSigner(r.from) != address(0)) revert InvalidRequest();
                _advance(r, hashBatch(requests, r.from));
                _emit(r);
            } else if (
                r.prevChainHash != requests[first].prevChainHash
                    || keccak256(r.signature) != keccak256(requests[first].signature)
            ) {
                revert InvalidRequest();
            }
        }
        for (uint256 i; i < requests.length; ++i) _call(requests[i]);
    }
}
