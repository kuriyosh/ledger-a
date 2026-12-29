// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {
    AccountKind,
    AccountStatus,
    AccountView,
    IKycRegistry,
    VaspStatus,
    VaspView
} from "./interfaces/IKycRegistry.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {LedgerAccount} from "./LedgerAccount.sol";
import {Blocklist} from "./Blocklist.sol";
import {IBlocklist} from "./interfaces/IBlocklist.sol";
import {RegistryLayout} from "./libraries/RegistryLayout.sol";

contract KycRegistry is IKycRegistry, ERC2771Context {
    uint8 public constant CUSTOMER_MANAGEMENT = 1;
    uint8 public constant EXCHANGE = 2;

    modifier onlyConsortium() {
        if (msg.sender != consortium()) revert NotConsortium(msg.sender);
        _;
    }

    constructor(address forwarder) ERC2771Context(forwarder) {
        RegistryLayout.get().initialized = true;
    }

    function initialize(address initialConsortium) external {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        if (layout.initialized) revert AlreadyInitialized();
        if (initialConsortium == address(0)) revert ZeroAddress();
        layout.initialized = true;
        layout.version = 1;
        layout.consortium = initialConsortium;
        layout.blocklist = new Blocklist(this);
        emit ConsortiumTransferred(address(0), initialConsortium);
    }

    function registerVasp(
        uint32 vaspId,
        address admin,
        address travelRuleSigner,
        string calldata name,
        string calldata endpoint,
        uint8 permissions
    ) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        if (layout.vasps[vaspId] != 0) revert VaspAlreadyRegistered(vaspId);
        if (admin == address(0) || travelRuleSigner == address(0)) revert ZeroAddress();
        uint64 nextVersion = ++layout.version;
        layout.vasps[vaspId] = RegistryLayout.packVasp(VaspStatus.ACTIVE, admin, uint64(block.timestamp));
        layout.travelRuleSigner[vaspId] = travelRuleSigner;
        layout.vaspName[vaspId] = name;
        layout.vaspEndpoint[vaspId] = endpoint;
        emit VaspRegistered(vaspId, admin, travelRuleSigner, name, endpoint, nextVersion);
        _registerAdmin(layout, vaspId, admin, nextVersion);
        _permissions(layout, vaspId, permissions);
    }

    function _permissions(RegistryLayout.Layout storage layout, uint32 id, uint8 value) private {
        if (value & ~(CUSTOMER_MANAGEMENT | EXCHANGE) != 0) revert InvalidPermissions(value);
        layout.permissions[id] = value;
        emit VaspPermissionsChanged(id, value, layout.version);
    }

    function setVaspPermissions(uint32 id, uint8 value) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        _registeredVasp(layout, id);
        if (value == layout.permissions[id]) return;
        ++layout.version;
        _permissions(layout, id, value);
    }

    function permissionsOf(uint32 id) public view returns (uint8) {
        return RegistryLayout.get().permissions[id];
    }

    function canExchange(uint32 id) external view returns (bool) {
        (VaspStatus status,,) = RegistryLayout.unpackVasp(RegistryLayout.get().vasps[id]);
        return status == VaspStatus.ACTIVE && permissionsOf(id) & EXCHANGE != 0;
    }

    function _requirePermission(uint32 id, AccountKind kind) private view {
        if (kind == AccountKind.CUSTOMER ? permissionsOf(id) & CUSTOMER_MANAGEMENT == 0 : permissionsOf(id) == 0) {
            revert MissingPermission(id);
        }
    }

    function setVaspStatus(uint32 vaspId, VaspStatus status) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        (VaspStatus current, address admin) = _registeredVasp(layout, vaspId);
        if (vaspId == 0) revert SystemVaspCannotBeSuspended();
        if (status == VaspStatus.NONE) revert InvalidVaspStatus(status);
        if (current == status) return;
        layout.vasps[vaspId] = RegistryLayout.packVasp(status, admin, uint64(block.timestamp));
        emit VaspStatusChanged(vaspId, status, ++layout.version, msg.sender);
    }

    function setVaspKeys(uint32 vaspId, address admin, address travelRuleSigner) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        (VaspStatus status, address previousAdmin) = _registeredVasp(layout, vaspId);
        if (admin == address(0) || travelRuleSigner == address(0)) revert ZeroAddress();
        if (admin == previousAdmin && layout.travelRuleSigner[vaspId] == travelRuleSigner) return;

        uint64 nextVersion = ++layout.version;
        emit VaspKeysChanged(vaspId, admin, travelRuleSigner, nextVersion);
        if (admin != previousAdmin) {
            _registerAdmin(layout, vaspId, admin, nextVersion);
            delete layout.adminVaspIdPlus1[previousAdmin];

            AccountView memory previous = getAccount(previousAdmin);
            if (previous.status == AccountStatus.ACTIVE || previous.status == AccountStatus.SUSPENDED) {
                _writeAccount(
                    layout,
                    previousAdmin,
                    vaspId,
                    AccountKind.OPERATOR,
                    AccountStatus.REVOKED,
                    0,
                    nextVersion,
                    bytes32(0)
                );
            }
        }
        layout.vasps[vaspId] = RegistryLayout.packVasp(status, admin, uint64(block.timestamp));
        layout.travelRuleSigner[vaspId] = travelRuleSigner;
    }

    function registerOperatorAccount(address account, uint32 vaspId, AccountKind kind) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        if (account == address(0)) revert ZeroAddress();
        if (kind != AccountKind.RELAYER && kind != AccountKind.OPERATOR) revert InvalidKind(kind);
        _registeredVasp(layout, vaspId);
        AccountView memory current = getAccount(account);
        if (current.status != AccountStatus.NONE) {
            revert InvalidTransition(account, current.status, AccountStatus.ACTIVE);
        }
        _writeAccount(layout, account, vaspId, kind, AccountStatus.ACTIVE, 0, ++layout.version, bytes32(0));
    }

    function blocklist() public view returns (IBlocklist) {
        return RegistryLayout.get().blocklist;
    }

    function enableEnforcement() external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        if (enforcementEnabled()) revert EnforcementAlreadyEnabled();
        layout.flags |= RegistryLayout.ENFORCEMENT_ENABLED;
        emit EnforcementEnabled(++layout.version, msg.sender);
    }

    function transferConsortium(address newConsortium) external onlyConsortium {
        if (newConsortium == address(0)) revert ZeroAddress();
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        address previous = layout.consortium;
        if (newConsortium == previous) return;
        layout.consortium = newConsortium;
        ++layout.version;
        emit ConsortiumTransferred(previous, newConsortium);
    }

    function enableLedgerAccounts(address implementation) external onlyConsortium {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        if (
            // Mixing EOA holders and smart accounts would leave some holders able to bypass sequencing.
            layout.version != 1 || layout.ledgerAccountImplementation != address(0) || implementation.code.length == 0
                || LedgerAccount(implementation).forwarder() != trustedForwarder()
                || address(LedgerAccount(implementation).currencies().registry()) != address(this)
        ) {
            revert InvalidLedgerAccount();
        }
        layout.ledgerAccountImplementation = implementation;
    }

    function accountSigner(address account) external view returns (address) {
        return RegistryLayout.get().accountSigner[account];
    }

    function registerLedgerAccount(address signer, AccountKind kind, uint64 validUntil)
        external
        returns (address account)
    {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        address implementation = layout.ledgerAccountImplementation;
        if (signer == address(0) || implementation == address(0)) revert InvalidLedgerAccount();
        bytes32 salt = keccak256(abi.encode(signer, kind));
        account = Clones.predictDeterministicAddress(implementation, salt);
        if (layout.accountSigner[account] == address(0)) {
            Clones.cloneDeterministic(implementation, salt);
            layout.accountSigner[account] = signer;
            emit LedgerAccountCreated(account, signer);
        }
        _registerAccount(account, kind, validUntil);
    }

    function registerAccount(address account, AccountKind kind, uint64 validUntil) external {
        if (RegistryLayout.get().ledgerAccountImplementation != address(0)) {
            revert InvalidLedgerAccount();
        }
        _registerAccount(account, kind, validUntil);
    }

    function _registerAccount(address account, AccountKind kind, uint64 validUntil) private {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        uint32 vaspId = _adminVaspId();
        _requireVaspActive(layout, vaspId);
        if (account == address(0)) revert ZeroAddress();
        if (kind != AccountKind.CUSTOMER && kind != AccountKind.VASP_TREASURY) revert InvalidKind(kind);
        _requirePermission(vaspId, kind);

        AccountView memory current = getAccount(account);
        if (current.status != AccountStatus.NONE && current.status != AccountStatus.REVOKED) {
            if (current.vaspId != vaspId) revert AccountOfOtherVasp(account, current.vaspId);
            revert InvalidTransition(account, current.status, AccountStatus.ACTIVE);
        }
        _writeAccount(layout, account, vaspId, kind, AccountStatus.ACTIVE, validUntil, ++layout.version, bytes32(0));
    }

    function suspendAccount(address account, bytes32 reason) external {
        AccountView memory current = _managedAccount(account);
        if (current.status != AccountStatus.ACTIVE) {
            revert InvalidTransition(account, current.status, AccountStatus.SUSPENDED);
        }
        _changeAccount(account, current, AccountStatus.SUSPENDED, reason);
    }

    function reinstateAccount(address account) external {
        AccountView memory current = _managedAccount(account);
        if (current.status != AccountStatus.SUSPENDED) {
            revert InvalidTransition(account, current.status, AccountStatus.ACTIVE);
        }
        _changeAccount(account, current, AccountStatus.ACTIVE, bytes32(0));
    }

    function revokeAccount(address account) external {
        AccountView memory current = _managedAccount(account);
        if (current.status != AccountStatus.ACTIVE && current.status != AccountStatus.SUSPENDED) {
            revert InvalidTransition(account, current.status, AccountStatus.REVOKED);
        }
        _changeAccount(account, current, AccountStatus.REVOKED, bytes32(0));
    }

    function renewAccount(address account, uint64 validUntil) external {
        AccountView memory current = _managedAccount(account);
        if (current.status != AccountStatus.ACTIVE) {
            revert InvalidTransition(account, current.status, AccountStatus.ACTIVE);
        }
        if (current.validUntil == validUntil) return;
        current.validUntil = validUntil;
        _changeAccount(account, current, AccountStatus.ACTIVE, bytes32(0));
    }

    function setVaspEndpoint(string calldata endpoint) external {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        uint32 vaspId = _adminVaspId();
        _requireVaspActive(layout, vaspId);
        (, address admin,) = RegistryLayout.unpackVasp(layout.vasps[vaspId]);
        if (keccak256(bytes(layout.vaspEndpoint[vaspId])) == keccak256(bytes(endpoint))) return;
        layout.vaspEndpoint[vaspId] = endpoint;
        layout.vasps[vaspId] = RegistryLayout.packVasp(VaspStatus.ACTIVE, admin, uint64(block.timestamp));
        ++layout.version;
        emit VaspEndpointChanged(vaspId, endpoint);
    }

    function getMembership(address account) public view returns (AccountView memory entry, bool active) {
        entry = getAccount(account);
        active = _isActive(entry) && !blocklist().isBlocked(account);
    }

    function isActive(address account) external view returns (bool) {
        (, bool active) = getMembership(account);
        return active;
    }

    function isHolder(address account) external view returns (bool) {
        return isVerified(account) && !blocklist().isBlocked(account);
    }

    function isVerified(address account) public view returns (bool) {
        AccountView memory entry = getAccount(account);
        return _isActive(entry) && (entry.kind == AccountKind.CUSTOMER || entry.kind == AccountKind.VASP_TREASURY);
    }

    function getAccount(address account) public view returns (AccountView memory) {
        return RegistryLayout.unpackAccount(RegistryLayout.get().accounts[account]);
    }

    function vaspOf(address account) external view returns (uint32) {
        return getAccount(account).vaspId;
    }

    function kindOf(address account) external view returns (AccountKind) {
        return getAccount(account).kind;
    }

    function getVasp(uint32 vaspId) external view returns (VaspView memory) {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        (VaspStatus status, address admin, uint64 updatedAt) = RegistryLayout.unpackVasp(layout.vasps[vaspId]);
        return VaspView({
            status: status,
            permissions: layout.permissions[vaspId],
            admin: admin,
            travelRuleSigner: layout.travelRuleSigner[vaspId],
            name: layout.vaspName[vaspId],
            endpoint: layout.vaspEndpoint[vaspId],
            updatedAt: updatedAt
        });
    }

    function travelRuleSignerOf(uint32 vaspId) external view returns (address) {
        return RegistryLayout.get().travelRuleSigner[vaspId];
    }

    function vaspIdOfAdmin(address admin) public view returns (bool found, uint32 vaspId) {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        uint32 plusOne = layout.adminVaspIdPlus1[admin];
        if (plusOne != 0) return (true, plusOne - 1);
        // The largest VASP ID cannot be encoded as ID + 1 in the fixed-width reverse lookup.
        (, address maxAdmin,) = RegistryLayout.unpackVasp(layout.vasps[type(uint32).max]);
        if (admin != address(0) && admin == maxAdmin) return (true, type(uint32).max);
        return (false, 0);
    }

    function enforcementEnabled() public view returns (bool) {
        return (RegistryLayout.get().flags & RegistryLayout.ENFORCEMENT_ENABLED) != 0;
    }

    function version() external view returns (uint64) {
        return RegistryLayout.get().version;
    }

    function consortium() public view returns (address) {
        return RegistryLayout.get().consortium;
    }

    function _isActive(AccountView memory entry) private view returns (bool) {
        if (entry.status != AccountStatus.ACTIVE || (entry.validUntil != 0 && block.timestamp > entry.validUntil)) {
            return false;
        }
        if (entry.kind == AccountKind.CUSTOMER && permissionsOf(entry.vaspId) & CUSTOMER_MANAGEMENT == 0) return false;
        if (entry.kind == AccountKind.VASP_TREASURY && permissionsOf(entry.vaspId) == 0) return false;
        (VaspStatus status,,) = RegistryLayout.unpackVasp(RegistryLayout.get().vasps[entry.vaspId]);
        return status == VaspStatus.ACTIVE;
    }

    function _adminVaspId() private view returns (uint32 vaspId) {
        address operator = _msgSender();
        (bool found, uint32 id) = vaspIdOfAdmin(operator);
        if (!found || getAccount(operator).status != AccountStatus.ACTIVE || blocklist().isBlocked(operator)) {
            revert NotVaspAdmin(operator);
        }
        _requireVaspActive(RegistryLayout.get(), id);
        return id;
    }

    function _registeredVasp(RegistryLayout.Layout storage layout, uint32 vaspId)
        private
        view
        returns (VaspStatus status, address admin)
    {
        (status, admin,) = RegistryLayout.unpackVasp(layout.vasps[vaspId]);
        if (status == VaspStatus.NONE) revert VaspNotFound(vaspId);
    }

    function _requireVaspActive(RegistryLayout.Layout storage layout, uint32 vaspId) private view {
        (VaspStatus status,,) = RegistryLayout.unpackVasp(layout.vasps[vaspId]);
        if (status != VaspStatus.ACTIVE) revert VaspNotActive(vaspId);
    }

    function _managedAccount(address account) private view returns (AccountView memory entry) {
        uint32 vaspId = _adminVaspId();
        entry = getAccount(account);
        if (entry.status != AccountStatus.NONE) {
            if (entry.vaspId != vaspId) revert AccountOfOtherVasp(account, entry.vaspId);
            if (entry.kind != AccountKind.CUSTOMER && entry.kind != AccountKind.VASP_TREASURY) {
                revert InvalidKind(entry.kind);
            }
            _requirePermission(vaspId, entry.kind);
        }
    }

    function _registerAdmin(RegistryLayout.Layout storage layout, uint32 vaspId, address admin, uint64 nextVersion)
        private
    {
        (bool assigned, uint32 adminVaspId) = vaspIdOfAdmin(admin);
        if (assigned && adminVaspId != vaspId) revert AccountOfOtherVasp(admin, adminVaspId);

        AccountView memory current = getAccount(admin);
        if (current.status != AccountStatus.NONE && current.status != AccountStatus.REVOKED) {
            if (current.vaspId != vaspId) revert AccountOfOtherVasp(admin, current.vaspId);
            if (current.status != AccountStatus.ACTIVE || current.kind != AccountKind.OPERATOR) {
                revert InvalidTransition(admin, current.status, AccountStatus.ACTIVE);
            }
        }

        if (vaspId != type(uint32).max) layout.adminVaspIdPlus1[admin] = vaspId + 1;
        if (current.status != AccountStatus.ACTIVE) {
            _writeAccount(layout, admin, vaspId, AccountKind.OPERATOR, AccountStatus.ACTIVE, 0, nextVersion, bytes32(0));
        }
    }

    function _changeAccount(address account, AccountView memory current, AccountStatus status, bytes32 reason) private {
        RegistryLayout.Layout storage layout = RegistryLayout.get();
        _writeAccount(
            layout, account, current.vaspId, current.kind, status, current.validUntil, ++layout.version, reason
        );
    }

    function _writeAccount(
        RegistryLayout.Layout storage layout,
        address account,
        uint32 vaspId,
        AccountKind kind,
        AccountStatus status,
        uint64 validUntil,
        uint64 nextVersion,
        bytes32 reason
    ) private {
        if (
            kind != AccountKind.CUSTOMER && kind != AccountKind.VASP_TREASURY
                && layout.accountSigner[account] != address(0)
        ) {
            revert InvalidLedgerAccount();
        }
        layout.accounts[account] = RegistryLayout.packAccount(
            AccountView({
                vaspId: vaspId, kind: kind, status: status, validUntil: validUntil, updatedAt: uint64(block.timestamp)
            })
        );
        emit AccountUpdated(account, vaspId, kind, status, validUntil, nextVersion, _msgSender(), reason);
    }
}
