// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {ContractRegistry} from "./ContractRegistry.sol";
import {IKycRegistry, AccountStatus} from "./interfaces/IKycRegistry.sol";
import {IAmlChecker} from "./interfaces/IAmlChecker.sol";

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

    ContractRegistry public immutable contractRegistry;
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
    error AmlCheckFailed(address target, address checker);
    error InsufficientGas();

    event AmlCheckPassed(bytes16 indexed requestId, address indexed target, address indexed checker);

    event ChainHashUpdated(
        address indexed signer, bytes32 indexed prevChainHash, bytes16 indexed requestId, bytes32 chainHash
    );

    constructor(ContractRegistry contracts_, address gateway_) EIP712("ledgerA Forwarder", "2") {
        contractRegistry = contracts_;
        registry = contracts_.registry();
        gateway = gateway_;
    }

    function _requireGateway() internal view virtual {
        if (msg.sender != gateway) revert UnauthorizedGateway();
    }

    // EIP-712 のドメインで別チェーンや別の Forwarder への署名の流用を防ぐ。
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

    // ERC-2771 では宛先が信頼する Forwarder からの呼び出しでしか署名者を復元できない。
    function _checker(address target) private view returns (IAmlChecker) {
        (, IAmlChecker checker, bool active) = contractRegistry.contracts(target);
        if (!active) return IAmlChecker(address(0));
        // 宛先が照会に対応していなくても verify が revert しないようにする。
        (bool ok, bytes memory result) =
            target.staticcall(abi.encodeCall(ERC2771Context.isTrustedForwarder, (address(this))));
        if (!ok || result.length < 32 || abi.decode(result, (uint256)) != 1) return IAmlChecker(address(0));
        return checker;
    }

    function _approved(IAmlChecker checker, ForwardRequestData calldata request) private view returns (bool) {
        if (address(checker) == address(0)) return false;
        // verify は Checker の revert や不正な戻り値も false として扱う。
        (bool ok, bytes memory result) =
            address(checker).staticcall(abi.encodeCall(IAmlChecker.check, (request.from, request.to, request.data)));
        return ok && result.length == 32 && abi.decode(result, (uint256)) == 1;
    }

    // 遮断後も未執行の依頼を取り消せるよう、キャンセルには口座の有効性を求めない。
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

    // 事前検証後に口座状態や Checker が変わり得るため、検証に通っても実行は保証されない。
    function verify(ForwardRequestData calldata request) external view returns (bool) {
        return request.value == 0 && request.requestId != 0 && request.deadline >= block.timestamp
            && request.prevChainHash == chainHashes[request.from] && _eligible(request)
            && _signed(request, hashRequest(request))
            && (request.to == address(0) || _approved(_checker(request.to), request));
    }

    // 同じ依頼の再実行を防ぐため、宛先を呼び出す前にハッシュを進める。
    function _advance(ForwardRequestData calldata request, bytes32 digest) private {
        if (request.value != 0 || request.requestId == 0) revert InvalidRequest();
        if (request.deadline < block.timestamp) revert ExpiredRequest(request.deadline);
        if (!_eligible(request)) revert SignerNotAllowed(request.from); // kyc ステータスチェック
        bytes32 expected = chainHashes[request.from];
        if (request.prevChainHash != expected) revert InvalidChainHash(expected, request.prevChainHash);
        if (!_signed(request, digest)) revert InvalidSignature(); // 署名の正当性
        chainHashes[request.from] = digest;
    }

    // 一括実行では先行操作で検査条件が変わり得るため、各操作の直前に Checker を呼ぶ。
    function _call(ForwardRequestData calldata request) private {
        IAmlChecker checker = _checker(request.to);
        if (address(checker) == address(0)) revert UntrustedTarget(request.to);
        if (!_approved(checker, request)) revert AmlCheckFailed(request.to, address(checker));
        emit AmlCheckPassed(request.requestId, request.to, address(checker));
        bytes memory input = abi.encodePacked(request.data, request.from); // 呼び出しデータの末尾に署名者のアドレスを付与 (ERC-2771 準拠)
        uint256 gasLimit = request.gas;
        address target = request.to;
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

    // 宛先ゼロのキャンセルは、資産を動かさずに同じ直前ハッシュの依頼を無効にする。
    function execute(ForwardRequestData calldata request) external {
        _requireGateway(); // gateway からのアクセスのみ許可
        _advance(request, hashRequest(request));
        if (request.to != address(0)) _call(request);
        _emit(request);
    }

    // 操作の抜き取りや並べ替えを防ぐため、各署名者が順序を含めた全件に署名する。
    function hashBatch(ForwardRequestData[] calldata requests, address signer) public view returns (bytes32) {
        bytes32[] memory digests = new bytes32[](requests.length);
        for (uint256 i; i < requests.length; ++i) digests[i] = hashRequest(requests[i]);
        return _hashTypedDataV4(keccak256(abi.encode(BATCH_TYPEHASH, signer, keccak256(abi.encodePacked(digests)))));
    }

    // 同じ署名者の操作が複数あっても、一括署名は取引連鎖の 1 件として扱う。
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
