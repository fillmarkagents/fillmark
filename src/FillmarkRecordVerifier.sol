// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {RLPReader} from "./lib/optimism/rlp/RLPReader.sol";
import {SecureMerkleTrie} from "./lib/optimism/trie/SecureMerkleTrie.sol";

interface ISP1Verifier {
    function VERIFIER_HASH() external pure returns (bytes32);
    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view;
}

/// The OP Stack predeploy that holds the newest Ethereum block the chain has seen.
interface IL1Block {
    function hash() external view returns (bytes32);
}

/// Keeps agent records proven by Fillmark's zkVM program, on Base.
/// A record is accepted when
/// 1. SP1's Groth16 verifier accepts the proof for the pinned program key,
/// 2. the Robinhood Chain block it was computed at is confirmed on Ethereum: the rollup holds a
///    confirmed assertion that ends at that block hash, read with a storage proof against an
///    Ethereum block header that Base knows,
/// 3. it was read from Fillmark's router v3, the ERC-8004 registries and the Kernel ECDSA
///    validator with the code the program was written for, over the asset list pinned here.
/// FillmarkFeeds only adds tokens and has no list of them, so the program cannot show the list
/// is complete. Anyone who proves Feeds holds a token outside the pinned list at a confirmed
/// block retires this contract from that block on; Fillmark then deploys one with the new list.
/// No owner, no upgrade. Records only move forward per agent.
contract FillmarkRecordVerifier {
    struct Totals {
        uint256 fills;
        uint256 feedbackFails;
        uint256 notional;
        int256 sumCost;
        bool hasWorst;
        int256 worst;
    }

    /// The zkVM program's journal: 33 words, zk/core/src/lib.rs `journal`.
    struct Record {
        uint256 version;
        uint256 agentId;
        bytes32 blockHash;
        uint256 blockNumber;
        uint256 timestamp;
        address router;
        bytes32 routerCodeHash;
        address registry;
        address registryImpl;
        address identity;
        address identityImpl;
        address validator;
        bytes32 validatorCodeHash;
        bytes32 assetsDigest;
        address identityOwner;
        address agentWallet;
        uint256 clients;
        uint256 routerClients;
        Totals all;
        uint256 ownAccounts;
        Totals own;
        int256 realized;
        uint256 held;
    }

    /// What the program's slot layout was written for. Set once at deployment.
    struct Pinned {
        address router;
        bytes32 routerCodeHash;
        address registry;
        address registryImpl;
        address identity;
        address identityImpl;
        address validator;
        bytes32 validatorCodeHash;
        bytes32 assetsDigest;
    }

    /// A confirmed rollup assertion that ends at a Robinhood Chain block hash. The fields are
    /// the assertion's AssertionCreated event: its parent, its after state (but the block hash)
    /// and the inbox accumulator.
    /// @param l1Header RLP of the Ethereum header Base's L1Block holds now, or one checkpointed here
    /// @param accountProof eth_getProof account proof of the rollup at that block
    /// @param storageProof eth_getProof storage proof of the assertion node's first word
    struct Confirmation {
        bytes l1Header;
        bytes32 parentAssertionHash;
        bytes32 sendRoot;
        uint64 inboxPosition;
        uint64 positionInMessage;
        uint8 machineStatus;
        bytes32 endHistoryRoot;
        bytes32 inboxAcc;
        bytes[] accountProof;
        bytes[] storageProof;
    }

    uint256 public constant JOURNAL_VERSION = 1;
    uint256 public constant JOURNAL_LENGTH = 33 * 32;
    /// Slot of `_assertions` in the rollup; a node's first word holds its status at byte 25.
    uint256 public constant ASSERTIONS_SLOT = 117;
    uint256 public constant CONFIRMED = 2;
    /// MachineStatus of an assertion that ended normally (ERRORED is 2).
    uint8 public constant FINISHED = 1;
    /// Slot of `_assets` in FillmarkFeeds; an entry's first word ends with its feed address.
    uint256 public constant FEEDS_ASSETS_SLOT = 0;
    /// SP1VerifierGroth16 v6.1.0 on Base (no owner), and its key hash.
    ISP1Verifier public constant SP1_VERIFIER = ISP1Verifier(0xb69f2584CBcFf99a58C4e7002E8b89Af54a6f4e2);
    bytes32 public constant SP1_VERIFIER_HASH = 0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696;
    IL1Block public constant L1_BLOCK = IL1Block(0x4200000000000000000000000000000000000015);
    /// The Robinhood Chain rollup on Ethereum.
    address public constant ROLLUP = 0x23A19d23e89166adedbDcB432518AB01e4272D94;
    /// FillmarkFeeds on Robinhood Chain, the price source router v3 is built with.
    address public constant FEEDS = 0xa54584AA004DD9E60522437A96F700d6d283EAA0;

    bytes32 public immutable programVKey;

    address public immutable router;
    bytes32 public immutable routerCodeHash;
    address public immutable registry;
    address public immutable registryImpl;
    address public immutable identity;
    address public immutable identityImpl;
    address public immutable validator;
    bytes32 public immutable validatorCodeHash;
    bytes32 public immutable assetsDigest;

    /// Ethereum block hashes Base held when someone stored them, for proofs built against them.
    mapping(bytes32 l1BlockHash => bool) public checkpointed;
    /// Lowest Robinhood Chain block at which Feeds was proven to hold a token outside the list;
    /// 0 while none was. Records at or after it are refused and not valid.
    uint256 public retiredAt;

    mapping(uint256 agentId => Record) private _records;

    event RecordProven(uint256 indexed agentId, uint256 blockNumber, bytes32 blockHash, bytes32 assertionHash);
    event Checkpointed(bytes32 l1BlockHash);
    event Retired(address token, uint256 blockNumber);

    error ZeroAddress();
    error WrongVerifier();
    error JournalLength();
    error JournalVersion();
    error NotPinned();
    error HeaderNotOnBase();
    error BadHeader();
    error NotConfirmed();
    error NotNewer();
    error RetiredBlock();
    error AssetList();
    error Listed();
    error NotInFeeds();
    error NotLower();

    constructor(bytes32 programVKey_, Pinned memory p) {
        if (
            p.router == address(0) || p.registry == address(0) || p.registryImpl == address(0)
                || p.identity == address(0) || p.identityImpl == address(0) || p.validator == address(0)
        ) revert ZeroAddress();
        if (SP1_VERIFIER.VERIFIER_HASH() != SP1_VERIFIER_HASH) revert WrongVerifier();
        programVKey = programVKey_;
        router = p.router;
        routerCodeHash = p.routerCodeHash;
        registry = p.registry;
        registryImpl = p.registryImpl;
        identity = p.identity;
        identityImpl = p.identityImpl;
        validator = p.validator;
        validatorCodeHash = p.validatorCodeHash;
        assetsDigest = p.assetsDigest;
    }

    /// Stores the Ethereum block hash Base holds now, so a proof built against it still lands
    /// after Base moves on to newer Ethereum blocks.
    function checkpoint() external returns (bytes32 h) {
        h = L1_BLOCK.hash();
        checkpointed[h] = true;
        emit Checkpointed(h);
    }

    /// @param publicValues the proof's journal
    /// @param proof SP1 Groth16 proof bytes
    /// @param c the confirmed assertion that ends at the journal's block hash
    function submit(bytes calldata publicValues, bytes calldata proof, Confirmation calldata c) external {
        if (publicValues.length != JOURNAL_LENGTH) revert JournalLength();
        SP1_VERIFIER.verifyProof(programVKey, publicValues, proof);
        Record memory r = abi.decode(publicValues, (Record));
        if (r.version != JOURNAL_VERSION) revert JournalVersion();
        if (retiredAt != 0 && r.blockNumber >= retiredAt) revert RetiredBlock();
        _checkPinned(r);
        bytes32 assertion = _confirm(r.blockHash, c);

        if (r.blockNumber <= _records[r.agentId].blockNumber) revert NotNewer();
        _records[r.agentId] = r;
        // forge-lint: disable-next-line(reentrancy-events)
        emit RecordProven(r.agentId, r.blockNumber, r.blockHash, assertion);
    }

    /// Retires this contract from a confirmed Robinhood Chain block at which FillmarkFeeds holds
    /// a token that is not in the pinned list. Only a lower block than the one kept is taken.
    /// @param assets the pinned list's bytes: per asset, ticker length, ticker, token
    /// @param token a token in Feeds and not in the list
    /// @param header RLP of the Robinhood Chain block header
    /// @param c the confirmed assertion that ends at that header's hash
    /// @param feedsAccountProof eth_getProof account proof of Feeds at that block
    /// @param feedsStorageProof eth_getProof storage proof of the token's `_assets` entry
    function retire(
        bytes calldata assets,
        address token,
        bytes calldata header,
        Confirmation calldata c,
        bytes[] calldata feedsAccountProof,
        bytes[] calldata feedsStorageProof
    ) external {
        _checkNotListed(assets, token);
        _confirm(keccak256(header), c);
        (bytes32 stateRoot, uint256 number) = _rhHeader(header);
        bytes32 slot = keccak256(abi.encode(token, FEEDS_ASSETS_SLOT));
        if (
            address(uint160(uint256(_storage(FEEDS, slot, stateRoot, feedsAccountProof, feedsStorageProof))))
                == address(0)
        ) {
            revert NotInFeeds();
        }
        if (retiredAt != 0 && number >= retiredAt) revert NotLower();
        retiredAt = number;
        // forge-lint: disable-next-line(reentrancy-events)
        emit Retired(token, number);
    }

    /// The newest proven record of an agent; blockNumber is 0 when there is none.
    function recordOf(uint256 agentId) external view returns (Record memory) {
        return _records[agentId];
    }

    /// Whether the agent has a record at a block before any proven retirement.
    function isValid(uint256 agentId) external view returns (bool) {
        uint256 n = _records[agentId].blockNumber;
        return n != 0 && (retiredAt == 0 || n < retiredAt);
    }

    function _checkPinned(Record memory r) private view {
        if (
            r.router != router || r.routerCodeHash != routerCodeHash || r.registry != registry
                || r.registryImpl != registryImpl || r.identity != identity || r.identityImpl != identityImpl
                || r.validator != validator || r.validatorCodeHash != validatorCodeHash
                || r.assetsDigest != assetsDigest
        ) revert NotPinned();
    }

    /// Same bytes as zk/core assets_digest; reverts when the token is one of them.
    function _checkNotListed(bytes calldata assets, address token) private view {
        if (keccak256(assets) != assetsDigest) revert AssetList();
        uint256 i = 0;
        // forge-lint: disable-start(require-revert-in-loop)
        while (i < assets.length) {
            uint256 at = i + 1 + uint8(assets[i]);
            if (at + 20 > assets.length) revert AssetList();
            if (address(bytes20(assets[at:at + 20])) == token) revert Listed();
            i = at + 20;
        }
        // forge-lint: disable-end(require-revert-in-loop)
    }

    /// Hash of the confirmed assertion that ends at `blockHash`; reverts when there is none.
    function _confirm(bytes32 blockHash, Confirmation calldata c) private view returns (bytes32 assertion) {
        if (c.machineStatus != FINISHED) revert NotConfirmed();
        bytes32 afterState = keccak256(
            abi.encode(blockHash, c.sendRoot, c.inboxPosition, c.positionInMessage, c.machineStatus, c.endHistoryRoot)
        );
        assertion = keccak256(abi.encodePacked(c.parentAssertionHash, afterState, c.inboxAcc));
        bytes32 node = _storage(
            ROLLUP,
            keccak256(abi.encode(assertion, ASSERTIONS_SLOT)),
            _l1StateRoot(c.l1Header),
            c.accountProof,
            c.storageProof
        );
        if ((uint256(node) >> 200) & 0xff != CONFIRMED) revert NotConfirmed();
    }

    /// State root of an Ethereum header Base holds now or one checkpointed here. The header hashes
    /// to a real block, so its fields sit at fixed offsets: 0xf9 and two length bytes, then
    /// 0xa0 parentHash, 0xa0 ommersHash, 0x94 coinbase, 0xa0 stateRoot.
    function _l1StateRoot(bytes calldata h) private view returns (bytes32) {
        bytes32 hash = keccak256(h);
        if (hash != L1_BLOCK.hash() && !checkpointed[hash]) revert HeaderNotOnBase();
        if (h.length < 123 || h[0] != 0xf9 || h[3] != 0xa0 || h[36] != 0xa0 || h[69] != 0x94 || h[90] != 0xa0) {
            revert BadHeader();
        }
        return bytes32(h[91:123]);
    }

    /// State root and number of a Robinhood Chain header (Ethereum layout).
    function _rhHeader(bytes calldata header) private pure returns (bytes32 stateRoot, uint256 number) {
        RLPReader.RLPItem[] memory f = RLPReader.readList(header);
        stateRoot = _word(f[3]);
        bytes memory b = RLPReader.readBytes(f[8]);
        if (b.length > 32) revert BadHeader();
        // forge-lint: disable-next-line(unsafe-typecast)
        number = uint256(bytes32(b)) >> (8 * (32 - b.length));
    }

    /// A storage word of `account` at a state root, from eth_getProof proofs. Missing keys revert.
    function _storage(
        address account,
        bytes32 slot,
        bytes32 stateRoot,
        bytes[] calldata accountProof,
        bytes[] calldata storageProof
    ) private pure returns (bytes32) {
        bytes memory a = SecureMerkleTrie.get(abi.encodePacked(account), accountProof, stateRoot);
        bytes32 storageRoot = _word(RLPReader.readList(a)[2]);
        bytes memory v = RLPReader.readBytes(SecureMerkleTrie.get(abi.encode(slot), storageProof, storageRoot));
        if (v.length > 32) revert NotConfirmed();
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes32(uint256(bytes32(v)) >> (8 * (32 - v.length)));
    }

    function _word(RLPReader.RLPItem memory item) private pure returns (bytes32 w) {
        bytes memory b = RLPReader.readBytes(item);
        if (b.length != 32) revert BadHeader();
        // forge-lint: disable-next-line(unsafe-typecast)
        w = bytes32(b);
    }
}
