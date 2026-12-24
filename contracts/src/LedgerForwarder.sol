// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {IKycRegistry, AccountStatus} from "./interfaces/IKycRegistry.sol";

contract LedgerForwarder is EIP712, ReentrancyGuardTransient {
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
    mapping(uint32 vaspId => bytes32) public vaspChainHashes;
    address private transient _activeSigner;
    bytes16 private transient _activeRequestId;

    function activeRequestId(address signer) external view returns (bytes16) {
        return signer == _activeSigner ? _activeRequestId : bytes16(0);
    }

    function chainHashes(address signer) public view returns (bytes32) {
        return vaspChainHashes[registry.vaspOf(signer)];
    }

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

    function _signed(ForwardRequestData calldata request, bytes32 digest) private pure returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, request.signature);
        return err == ECDSA.RecoverError.NoError && signer == request.from;
    }

    function verify(ForwardRequestData calldata request) external view returns (bool) {
        return request.value == 0 && request.requestId != 0 && request.deadline >= block.timestamp
            && request.prevChainHash == chainHashes(request.from) && _eligible(request)
            && (request.to == address(0) || _trusted(request.to)) && _signed(request, hashRequest(request));
    }

    function _check(ForwardRequestData calldata request, bytes32 digest) private returns (uint32 vaspId) {
        if (request.value != 0 || request.requestId == 0) revert InvalidRequest();
        if (request.deadline < block.timestamp) revert ExpiredRequest(request.deadline);
        if (!_eligible(request)) revert SignerNotAllowed(request.from);
        vaspId = registry.vaspOf(request.from);
        bytes32 expected = vaspChainHashes[vaspId];
        if (request.prevChainHash != expected) revert InvalidChainHash(expected, request.prevChainHash);
        if (!_signed(request, digest)) revert InvalidSignature();
        _activeSigner = request.from;
        _activeRequestId = request.requestId;
    }

    function _call(ForwardRequestData calldata request) private {
        if (!_trusted(request.to)) revert UntrustedTarget(request.to);
        bytes memory input = abi.encodePacked(request.data, request.from);
        uint256 gasLimit = request.gas;
        address target = request.to;
        // A relayer must not be able to silently reduce the signed gas budget under EIP-150.
        assembly ("memory-safe") {
            let ok := call(gasLimit, target, 0, add(input, 32), mload(input), 0, 0)
            if iszero(ok) {
                let p := mload(0x40)
                returndatacopy(p, 0, returndatasize())
                revert(p, returndatasize())
            }
        }
        if (gasleft() < gasLimit / 63) revert InsufficientGas();
    }

    function _commit(ForwardRequestData calldata request, uint32 vaspId, bytes32 digest) private {
        delete _activeSigner;
        delete _activeRequestId;
        vaspChainHashes[vaspId] = digest;
        emit ChainHashUpdated(request.from, request.prevChainHash, request.requestId, digest);
    }

    function execute(ForwardRequestData calldata request) external nonReentrant {
        _requireGateway();
        bytes32 digest = hashRequest(request);
        uint32 vaspId = _check(request, digest);
        // ManagedCurrency must see the signed predecessor until the debit succeeds.
        if (request.to != address(0)) _call(request);
        _commit(request, vaspId, digest);
    }

    function hashBatch(ForwardRequestData[] calldata requests, address signer) public view returns (bytes32) {
        bytes32[] memory digests = new bytes32[](requests.length);
        for (uint256 i; i < requests.length; ++i) digests[i] = hashRequest(requests[i]);
        return _hashTypedDataV4(keccak256(abi.encode(BATCH_TYPEHASH, signer, keccak256(abi.encodePacked(digests)))));
    }

    function executeAll(ForwardRequestData[] calldata requests) external nonReentrant {
        _requireGateway();
        if (requests.length < 2 || requests.length > 4) revert InvalidRequest();
        ForwardRequestData calldata first = requests[0];
        bytes32 digest = hashBatch(requests, first.from);
        uint32 vaspId = _check(first, digest);
        for (uint256 i; i < requests.length; ++i) {
            ForwardRequestData calldata r = requests[i];
            if (
                r.value != 0 || r.to == address(0) || r.from != first.from || r.requestId != first.requestId
                    || r.deadline != first.deadline || r.prevChainHash != first.prevChainHash
                    || keccak256(r.signature) != keccak256(first.signature)
            ) revert InvalidRequest();
            _call(r);
        }
        _commit(first, vaspId, digest);
    }
}
