// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {FillmarkRecordVerifier} from "../src/FillmarkRecordVerifier.sol";

/// Runs on Base forks at the blocks in the fixture (record/test/zkbase.ts): the published proof
/// of agent 26144, the rollup proof that its assertion is confirmed on Ethereum, Feeds' proof for
/// one listed token at its block, and the same for a later confirmed and a pending assertion. Needs BASE_RPC, an archive endpoint for Base mainnet; skipped
/// without it.
contract RecordVerifierTest is Test {
    string constant FIXTURE = "test/fixtures/record-verifier.json";

    string j;
    uint256 later;
    FillmarkRecordVerifier v;
    bytes publicValues;
    bytes proof;
    FillmarkRecordVerifier.Confirmation c;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        j = vm.readFile(FIXTURE);
        vm.createSelectFork(rpc, vm.parseJsonUint(j, ".baseBlock"));
        later = vm.createFork(rpc, vm.parseJsonUint(j, ".laterBaseBlock"));
        publicValues = vm.parseJsonBytes(j, ".publicValues");
        proof = vm.parseJsonBytes(j, ".proof");
        c.l1Header = vm.parseJsonBytes(j, ".l1Header");
        c.parentAssertionHash = vm.parseJsonBytes32(j, ".parentAssertionHash");
        c.sendRoot = vm.parseJsonBytes32(j, ".sendRoot");
        c.inboxPosition = uint64(vm.parseJsonUint(j, ".inboxPosition"));
        c.positionInMessage = uint64(vm.parseJsonUint(j, ".positionInMessage"));
        c.machineStatus = uint8(vm.parseJsonUint(j, ".machineStatus"));
        c.endHistoryRoot = vm.parseJsonBytes32(j, ".endHistoryRoot");
        c.inboxAcc = vm.parseJsonBytes32(j, ".inboxAcc");
        c.accountProof = vm.parseJsonBytesArray(j, ".accountProof");
        c.storageProof = vm.parseJsonBytesArray(j, ".storageProof");
        v = _deploy(_pinned());
    }

    function _pinned() internal view returns (FillmarkRecordVerifier.Pinned memory p) {
        p.router = vm.parseJsonAddress(j, ".pinned.router");
        p.routerCodeHash = vm.parseJsonBytes32(j, ".pinned.routerCodeHash");
        p.registry = vm.parseJsonAddress(j, ".pinned.registry");
        p.registryImpl = vm.parseJsonAddress(j, ".pinned.registryImpl");
        p.identity = vm.parseJsonAddress(j, ".pinned.identity");
        p.identityImpl = vm.parseJsonAddress(j, ".pinned.identityImpl");
        p.validator = vm.parseJsonAddress(j, ".pinned.validator");
        p.validatorCodeHash = vm.parseJsonBytes32(j, ".pinned.validatorCodeHash");
        p.assetsDigest = vm.parseJsonBytes32(j, ".pinned.assetsDigest");
    }

    function _deploy(FillmarkRecordVerifier.Pinned memory p) internal returns (FillmarkRecordVerifier) {
        return new FillmarkRecordVerifier(vm.parseJsonBytes32(j, ".programVKey"), p);
    }

    /// A verifier pinned to the list without its last token, which Feeds holds.
    function _short() internal returns (FillmarkRecordVerifier) {
        FillmarkRecordVerifier.Pinned memory p = _pinned();
        p.assetsDigest = keccak256(vm.parseJsonBytes(j, ".assetsButLast"));
        return _deploy(p);
    }

    /// The confirmation of another assertion in the fixture (".later" or ".pending").
    function _other(string memory k) internal view returns (FillmarkRecordVerifier.Confirmation memory o) {
        o.l1Header = c.l1Header;
        o.parentAssertionHash = vm.parseJsonBytes32(j, string.concat(k, ".parentAssertionHash"));
        o.sendRoot = vm.parseJsonBytes32(j, string.concat(k, ".sendRoot"));
        o.inboxPosition = uint64(vm.parseJsonUint(j, string.concat(k, ".inboxPosition")));
        o.positionInMessage = uint64(vm.parseJsonUint(j, string.concat(k, ".positionInMessage")));
        o.machineStatus = uint8(vm.parseJsonUint(j, string.concat(k, ".machineStatus")));
        o.endHistoryRoot = vm.parseJsonBytes32(j, string.concat(k, ".endHistoryRoot"));
        o.inboxAcc = vm.parseJsonBytes32(j, string.concat(k, ".inboxAcc"));
        o.accountProof = vm.parseJsonBytesArray(j, string.concat(k, ".accountProof"));
        o.storageProof = vm.parseJsonBytesArray(j, string.concat(k, ".storageProof"));
    }

    function _retire(FillmarkRecordVerifier t, bytes memory assets, bytes memory header) internal {
        t.retire(
            assets,
            vm.parseJsonAddress(j, ".lastToken"),
            header,
            c,
            vm.parseJsonBytesArray(j, ".feedsAccountProof"),
            vm.parseJsonBytesArray(j, ".feedsStorageProof")
        );
    }

    function _retireAt(FillmarkRecordVerifier t, string memory k) internal {
        t.retire(
            vm.parseJsonBytes(j, ".assetsButLast"),
            vm.parseJsonAddress(j, ".lastToken"),
            vm.parseJsonBytes(j, string.concat(k, ".rhHeader")),
            _other(k),
            vm.parseJsonBytesArray(j, string.concat(k, ".feedsAccountProof")),
            vm.parseJsonBytesArray(j, string.concat(k, ".feedsStorageProof"))
        );
    }

    function test_acceptsTheProvenRecord() public {
        uint256 gasBefore = gasleft();
        v.submit(publicValues, proof, c);
        emit log_named_uint("submit gas", gasBefore - gasleft());

        FillmarkRecordVerifier.Record memory want = abi.decode(publicValues, (FillmarkRecordVerifier.Record));
        FillmarkRecordVerifier.Record memory got = v.recordOf(26144);
        assertEq(keccak256(abi.encode(got)), keccak256(abi.encode(want)), "stored record differs from the journal");
        assertEq(got.agentId, 26144);
        assertEq(got.blockNumber, 122083277);
        assertTrue(v.isValid(26144));
        // The contract's fixed addresses are the ones the fixture builder checked on live chains.
        assertEq(address(v.SP1_VERIFIER()), vm.parseJsonAddress(j, ".sp1Verifier"));
        assertEq(v.ROLLUP(), vm.parseJsonAddress(j, ".rollup"));
        assertEq(v.FEEDS(), vm.parseJsonAddress(j, ".feeds"));
    }

    function test_acceptsAfterBaseMovesOnWhenCheckpointed() public {
        v.checkpoint();
        vm.makePersistent(address(v));
        vm.selectFork(later);
        v.submit(publicValues, proof, c);
        assertEq(v.recordOf(26144).blockNumber, 122083277);
    }

    function test_refusesAfterBaseMovesOnWithoutCheckpoint() public {
        vm.makePersistent(address(v));
        vm.selectFork(later);
        vm.expectRevert(FillmarkRecordVerifier.HeaderNotOnBase.selector);
        v.submit(publicValues, proof, c);
    }

    function test_refusesAChangedRecord() public {
        bytes memory changed = bytes.concat(publicValues);
        changed[changed.length - 1] ^= 0x01;
        vm.expectRevert();
        v.submit(changed, proof, c);
    }

    function test_refusesALongerJournal() public {
        vm.expectRevert(FillmarkRecordVerifier.JournalLength.selector);
        v.submit(bytes.concat(publicValues, hex"00"), proof, c);
    }

    function test_refusesAnotherAssertion() public {
        c.inboxAcc = keccak256(abi.encode(c.inboxAcc));
        vm.expectRevert();
        v.submit(publicValues, proof, c);
    }

    function test_refusesAnotherHeader() public {
        c.l1Header[c.l1Header.length - 1] ^= 0x01;
        vm.expectRevert(FillmarkRecordVerifier.HeaderNotOnBase.selector);
        v.submit(publicValues, proof, c);
    }

    function test_refusesTheSameBlockTwice() public {
        v.submit(publicValues, proof, c);
        vm.expectRevert(FillmarkRecordVerifier.NotNewer.selector);
        v.submit(publicValues, proof, c);
    }

    function test_refusesOtherPinnedCode() public {
        FillmarkRecordVerifier.Pinned memory p = _pinned();
        p.routerCodeHash = keccak256("other router code");
        FillmarkRecordVerifier other = _deploy(p);
        vm.expectRevert(FillmarkRecordVerifier.NotPinned.selector);
        other.submit(publicValues, proof, c);
    }

    function test_refusesAnErroredAssertion() public {
        c.machineStatus = 2;
        vm.expectRevert(FillmarkRecordVerifier.NotConfirmed.selector);
        v.submit(publicValues, proof, c);
    }

    /// A verifier pinned to the list without its last token: Feeds holds that token at the
    /// proof's confirmed block, so anyone can retire it, and records from then on are refused.
    function test_retiresWhenFeedsHoldsATokenOutsideTheList() public {
        FillmarkRecordVerifier short = _short();
        _retire(short, vm.parseJsonBytes(j, ".assetsButLast"), vm.parseJsonBytes(j, ".rhHeader"));
        assertEq(short.retiredAt(), 122083277);
        vm.expectRevert(FillmarkRecordVerifier.RetiredBlock.selector);
        short.submit(publicValues, proof, c);
    }

    function test_retireKeepsTheLowestBlock() public {
        FillmarkRecordVerifier short = _short();
        _retireAt(short, ".later");
        assertEq(short.retiredAt(), vm.parseJsonUint(j, ".later.rhBlock"));
        _retire(short, vm.parseJsonBytes(j, ".assetsButLast"), vm.parseJsonBytes(j, ".rhHeader"));
        assertEq(short.retiredAt(), 122083277);
        vm.expectRevert(FillmarkRecordVerifier.NotLower.selector);
        _retireAt(short, ".later");
    }

    function test_refusesRetiringAtAPendingAssertion() public {
        FillmarkRecordVerifier short = _short();
        vm.expectRevert(FillmarkRecordVerifier.NotConfirmed.selector);
        _retireAt(short, ".pending");
    }

    function test_refusesRetiringForAListedToken() public {
        vm.expectRevert(FillmarkRecordVerifier.Listed.selector);
        _retire(v, vm.parseJsonBytes(j, ".assets"), vm.parseJsonBytes(j, ".rhHeader"));
    }

    function test_refusesRetiringWithAnotherList() public {
        vm.expectRevert(FillmarkRecordVerifier.AssetList.selector);
        _retire(v, vm.parseJsonBytes(j, ".assetsButLast"), vm.parseJsonBytes(j, ".rhHeader"));
    }

    function test_refusesRetiringWithAnUnconfirmedHeader() public {
        FillmarkRecordVerifier short = _short();
        bytes memory header = vm.parseJsonBytes(j, ".rhHeader");
        header[header.length - 1] ^= 0x01;
        vm.expectRevert();
        _retire(short, vm.parseJsonBytes(j, ".assetsButLast"), header);
    }
}
