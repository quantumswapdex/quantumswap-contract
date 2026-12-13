// SPDX-License-Identifier: MIT
pragma solidity 0.7.6;

interface IQuantumSwapToken {
    function totalSupply() external view returns (uint256);
    function decimals() external view returns (uint8);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

library SafeMath {
    function add(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 c = a + b;
        require(c >= a, "SafeMath: add overflow");
        return c;
    }
    function sub(uint256 a, uint256 b) internal pure returns (uint256) {
        require(b <= a, "SafeMath: sub underflow");
        return a - b;
    }
    function mul(uint256 a, uint256 b) internal pure returns (uint256) {
        if (a == 0) return 0;
        uint256 c = a * b;
        require(c / a == b, "SafeMath: mul overflow");
        return c;
    }
    function div(uint256 a, uint256 b) internal pure returns (uint256) {
        require(b > 0, "SafeMath: div by zero");
        return a / b;
    }
}

/// @title QuantumSwapVesting
/// @notice Holds the entire QS supply and releases it per the published schedule.
///         All admin actions require 3 of 5 signer confirmations (on-chain; no ecrecover).
contract QuantumSwapVesting {
    using SafeMath for uint256;

    // ---------------------------------------------------------------- constants
    uint256 public constant SIGNER_COUNT = 5;
    uint256 public constant THRESHOLD = 3;
    uint256 public constant MONTH = 30 days;
    uint256 public constant PROPOSAL_LIFETIME = 30 days;
    uint256 public constant UNSOLD_LOCK = 12 * MONTH;
    uint256 public constant MAX_BATCH = 100;
    uint256 public constant BPS = 10000;
    uint256 public constant TOTAL_SUPPLY_WHOLE = 10000000000; // 10B QS

    uint8 public constant LIQUIDITY   = 0;
    uint8 public constant PUBLIC_T1   = 1;
    uint8 public constant PUBLIC_T2   = 2;
    uint8 public constant PUBLIC_T3   = 3;
    uint8 public constant PRIVATE_A   = 4;
    uint8 public constant PRIVATE_B   = 5;
    uint8 public constant RESERVES    = 6;
    uint8 public constant PLATFORM    = 7;
    uint8 public constant DEV_GRANTS  = 8;
    uint8 public constant FOUNDATION  = 9;
    uint8 public constant TEAM        = 10;
    uint8 public constant PRE_SEED    = 11;
    uint8 public constant BOUNTIES    = 12;
    uint8 public constant BUCKET_COUNT = 13;

    uint8 public constant ACTION_SET_TGE          = 1;
    uint8 public constant ACTION_ADD_ALLOCATIONS  = 2;
    uint8 public constant ACTION_TREASURY_RELEASE = 3;
    uint8 public constant ACTION_REPLACE_SIGNER   = 4;
    uint8 public constant ACTION_ROLL_A_TO_B      = 5;
    uint8 public constant ACTION_RELEASE_UNSOLD   = 6;

    // ---------------------------------------------------------------- storage
    struct Bucket {
        uint256 amount;       // current capacity (base units)
        uint16  tgeBps;       // unlocked at TGE, in basis points
        uint8   cliffMonths;  // months after TGE before linear vesting starts
        uint8   linearMonths; // equal monthly releases after the cliff (0 = all at TGE)
        bool    treasury;     // true = multisig-released; false = beneficiary-claimed
    }

    struct Proposal {
        uint8   action;
        bytes   data;
        address proposer;
        uint256 createdAt;
        bool    executed;
    }

    IQuantumSwapToken public immutable token;
    uint256 public immutable totalSupplyUnits;
    uint256 public tgeTime; // 0 until set by multisig

    address[SIGNER_COUNT] private _signers;
    mapping(address => bool) public isSigner;

    Bucket[BUCKET_COUNT] public buckets;
    mapping(uint8 => uint256) public allocatedTotal;   // beneficiary buckets
    mapping(uint8 => uint256) public claimedTotal;     // beneficiary buckets
    mapping(uint8 => uint256) public treasuryReleased; // treasury buckets
    mapping(uint8 => mapping(address => uint256)) public allocationOf;
    mapping(uint8 => mapping(address => uint256)) public claimedOf;

    uint256 public proposalCount;
    mapping(uint256 => Proposal) private _proposals;
    mapping(uint256 => mapping(address => bool)) public confirmed;

    // ---------------------------------------------------------------- events
    event ProposalCreated(uint256 indexed id, uint8 indexed action, address indexed proposer);
    event ProposalConfirmed(uint256 indexed id, address indexed signer);
    event ProposalRevoked(uint256 indexed id, address indexed signer);
    event ProposalExecuted(uint256 indexed id, address indexed executor);
    event TGESet(uint256 tgeTime);
    event AllocationAdded(uint8 indexed bucket, address indexed beneficiary, uint256 amount);
    event Claimed(uint8 indexed bucket, address indexed beneficiary, uint256 amount);
    event TreasuryReleased(uint8 indexed bucket, address indexed to, uint256 amount);
    event SignerReplaced(address indexed oldSigner, address indexed newSigner);
    event PrivateRolled(uint256 amount);
    event UnsoldReleased(uint8 indexed bucket, address indexed to, uint256 amount);

    modifier onlySigner() {
        require(isSigner[msg.sender], "Vesting: not signer");
        _;
    }

    // ---------------------------------------------------------------- constructor
    constructor(address token_, address[SIGNER_COUNT] memory signers_) {
        require(token_ != address(0), "Vesting: zero token");
        IQuantumSwapToken t = IQuantumSwapToken(token_);
        uint256 unit = 10 ** uint256(t.decimals());
        uint256 supply = TOTAL_SUPPLY_WHOLE.mul(unit);
        require(t.totalSupply() == supply, "Vesting: unexpected supply");
        token = t;
        totalSupplyUnits = supply;

        for (uint256 i = 0; i < SIGNER_COUNT; i++) {
            address s = signers_[i];
            require(s != address(0), "Vesting: zero signer");
            require(s != address(this) && s != token_, "Vesting: invalid signer");
            require(!isSigner[s], "Vesting: duplicate signer");
            isSigner[s] = true;
            _signers[i] = s;
        }

        uint256 M = 1000000 * unit; // 1 million QS
        //                 amount        tgeBps cliff linear treasury
        _init(LIQUIDITY,  2000 * M,     10000, 0,  0,  true);
        _init(PUBLIC_T1,   500 * M,      1000, 3,  9,  false);
        _init(PUBLIC_T2,   500 * M,      1500, 0,  8,  false);
        _init(PUBLIC_T3,   500 * M,      2000, 0,  6,  false);
        _init(PRIVATE_A,   750 * M,         0, 12, 18, false);
        _init(PRIVATE_B,   750 * M,         0, 6,  18, false);
        _init(RESERVES,   1000 * M,         0, 12, 24, true);
        _init(PLATFORM,   1000 * M,         0, 6,  18, true);
        _init(DEV_GRANTS, 1000 * M,         0, 6,  18, true);
        _init(FOUNDATION, 1000 * M,         0, 12, 18, true);
        _init(TEAM,        800 * M,         0, 12, 36, false);
        _init(PRE_SEED,    100 * M,         0, 12, 24, false);
        _init(BOUNTIES,    100 * M,     10000, 0,  0,  false);

        uint256 sum;
        for (uint8 b = 0; b < BUCKET_COUNT; b++) sum = sum.add(buckets[b].amount);
        require(sum == supply, "Vesting: buckets != supply");
    }

    function _init(uint8 b, uint256 amount, uint16 tgeBps, uint8 cliff, uint8 linear, bool treasury) private {
        require(tgeBps <= BPS, "Vesting: bad bps");
        require(linear > 0 || (cliff == 0 && tgeBps == BPS), "Vesting: bad schedule");
        buckets[b] = Bucket(amount, tgeBps, cliff, linear, treasury);
    }

    // ---------------------------------------------------------------- vesting math
    function _vested(uint8 b, uint256 total) internal view returns (uint256) {
        if (tgeTime == 0 || block.timestamp < tgeTime || total == 0) return 0;
        Bucket storage k = buckets[b];
        if (k.linearMonths == 0) return total;
        uint256 atTge = total.mul(k.tgeBps) / BPS;
        uint256 months = (block.timestamp - tgeTime) / MONTH;
        if (months <= k.cliffMonths) return atTge;
        uint256 vestedMonths = months - k.cliffMonths;
        if (vestedMonths >= k.linearMonths) return total;
        return atTge.add(total.sub(atTge).mul(vestedMonths) / k.linearMonths);
    }

    // ---------------------------------------------------------------- beneficiary claims
    function vestedOf(uint8 bucket, address beneficiary) public view returns (uint256) {
        require(bucket < BUCKET_COUNT && !buckets[bucket].treasury, "Vesting: not beneficiary bucket");
        return _vested(bucket, allocationOf[bucket][beneficiary]);
    }

    function claimableOf(uint8 bucket, address beneficiary) public view returns (uint256) {
        return vestedOf(bucket, beneficiary).sub(claimedOf[bucket][beneficiary]);
    }

    function claim(uint8 bucket) public returns (uint256 amount) {
        amount = claimableOf(bucket, msg.sender);
        require(amount > 0, "Vesting: nothing to claim");
        claimedOf[bucket][msg.sender] = claimedOf[bucket][msg.sender].add(amount);
        claimedTotal[bucket] = claimedTotal[bucket].add(amount);
        require(token.transfer(msg.sender, amount), "Vesting: transfer failed");
        emit Claimed(bucket, msg.sender, amount);
    }

    function claimAll() external returns (uint256 total) {
        for (uint8 b = 0; b < BUCKET_COUNT; b++) {
            if (buckets[b].treasury) continue;
            if (claimableOf(b, msg.sender) > 0) total = total.add(claim(b));
        }
        require(total > 0, "Vesting: nothing to claim");
    }

    // ---------------------------------------------------------------- treasury views
    function treasuryVested(uint8 bucket) public view returns (uint256) {
        require(bucket < BUCKET_COUNT && buckets[bucket].treasury, "Vesting: not treasury bucket");
        return _vested(bucket, buckets[bucket].amount);
    }

    function treasuryAvailable(uint8 bucket) public view returns (uint256) {
        return treasuryVested(bucket).sub(treasuryReleased[bucket]);
    }

    function unallocated(uint8 bucket) public view returns (uint256) {
        require(bucket < BUCKET_COUNT && !buckets[bucket].treasury, "Vesting: not beneficiary bucket");
        return buckets[bucket].amount.sub(allocatedTotal[bucket]);
    }

    // ---------------------------------------------------------------- multisig: propose
    function proposeSetTGE(uint256 tge) external onlySigner returns (uint256) {
        require(tgeTime == 0, "Vesting: TGE already set");
        require(tge >= block.timestamp, "Vesting: TGE in past");
        return _propose(ACTION_SET_TGE, abi.encode(tge));
    }

    function proposeAddAllocations(uint8 bucket, address[] calldata beneficiaries, uint256[] calldata amounts)
        external onlySigner returns (uint256)
    {
        require(bucket < BUCKET_COUNT && !buckets[bucket].treasury, "Vesting: not beneficiary bucket");
        require(beneficiaries.length == amounts.length, "Vesting: length mismatch");
        require(beneficiaries.length > 0 && beneficiaries.length <= MAX_BATCH, "Vesting: bad batch size");
        return _propose(ACTION_ADD_ALLOCATIONS, abi.encode(bucket, beneficiaries, amounts));
    }

    function proposeTreasuryRelease(uint8 bucket, address to, uint256 amount) external onlySigner returns (uint256) {
        require(bucket < BUCKET_COUNT && buckets[bucket].treasury, "Vesting: not treasury bucket");
        require(to != address(0) && amount > 0, "Vesting: bad release");
        return _propose(ACTION_TREASURY_RELEASE, abi.encode(bucket, to, amount));
    }

    function proposeReplaceSigner(address oldSigner, address newSigner) external onlySigner returns (uint256) {
        require(isSigner[oldSigner], "Vesting: old not signer");
        require(newSigner != address(0) && !isSigner[newSigner], "Vesting: bad new signer");
        return _propose(ACTION_REPLACE_SIGNER, abi.encode(oldSigner, newSigner));
    }

    /// @notice Unfilled Private Tier A rolls into Tier B (before TGE only).
    function proposeRollPrivateAToB(uint256 amount) external onlySigner returns (uint256) {
        require(tgeTime == 0, "Vesting: TGE already set");
        require(amount > 0, "Vesting: zero amount");
        return _propose(ACTION_ROLL_A_TO_B, abi.encode(amount));
    }

    /// @notice Unsold public-tier tokens, releasable only 12 months after TGE.
    function proposeReleaseUnsold(uint8 bucket, address to, uint256 amount) external onlySigner returns (uint256) {
        require(bucket == PUBLIC_T1 || bucket == PUBLIC_T2 || bucket == PUBLIC_T3, "Vesting: not public tier");
        require(to != address(0) && amount > 0, "Vesting: bad release");
        return _propose(ACTION_RELEASE_UNSOLD, abi.encode(bucket, to, amount));
    }

    function _propose(uint8 action, bytes memory data) private returns (uint256 id) {
        id = ++proposalCount;
        _proposals[id] = Proposal(action, data, msg.sender, block.timestamp, false);
        confirmed[id][msg.sender] = true;
        emit ProposalCreated(id, action, msg.sender);
        emit ProposalConfirmed(id, msg.sender);
    }

    // ---------------------------------------------------------------- multisig: confirm / revoke / execute
    function _requireOpen(uint256 id) private view {
        require(id > 0 && id <= proposalCount, "Vesting: no proposal");
        Proposal storage p = _proposals[id];
        require(!p.executed, "Vesting: already executed");
        require(block.timestamp <= p.createdAt.add(PROPOSAL_LIFETIME), "Vesting: proposal expired");
    }

    function confirm(uint256 id) external onlySigner {
        _requireOpen(id);
        require(!confirmed[id][msg.sender], "Vesting: already confirmed");
        confirmed[id][msg.sender] = true;
        emit ProposalConfirmed(id, msg.sender);
    }

    function revoke(uint256 id) external onlySigner {
        _requireOpen(id);
        require(confirmed[id][msg.sender], "Vesting: not confirmed");
        confirmed[id][msg.sender] = false;
        emit ProposalRevoked(id, msg.sender);
    }

    /// @notice Counts confirmations from current signers only (replaced signers no longer count).
    function confirmationCount(uint256 id) public view returns (uint256 count) {
        for (uint256 i = 0; i < SIGNER_COUNT; i++) {
            if (confirmed[id][_signers[i]]) count++;
        }
    }

    function execute(uint256 id) external onlySigner {
        _requireOpen(id);
        require(confirmationCount(id) >= THRESHOLD, "Vesting: not enough confirmations");
        Proposal storage p = _proposals[id];
        p.executed = true;

        if (p.action == ACTION_SET_TGE) {
            _execSetTGE(abi.decode(p.data, (uint256)));
        } else if (p.action == ACTION_ADD_ALLOCATIONS) {
            (uint8 b, address[] memory who, uint256[] memory amts) = abi.decode(p.data, (uint8, address[], uint256[]));
            _execAddAllocations(b, who, amts);
        } else if (p.action == ACTION_TREASURY_RELEASE) {
            (uint8 b, address to, uint256 amt) = abi.decode(p.data, (uint8, address, uint256));
            _execTreasuryRelease(b, to, amt);
        } else if (p.action == ACTION_REPLACE_SIGNER) {
            (address o, address n) = abi.decode(p.data, (address, address));
            _execReplaceSigner(o, n);
        } else if (p.action == ACTION_ROLL_A_TO_B) {
            _execRollAToB(abi.decode(p.data, (uint256)));
        } else if (p.action == ACTION_RELEASE_UNSOLD) {
            (uint8 b, address to, uint256 amt) = abi.decode(p.data, (uint8, address, uint256));
            _execReleaseUnsold(b, to, amt);
        } else {
            revert("Vesting: unknown action");
        }
        emit ProposalExecuted(id, msg.sender);
    }

    // ---------------------------------------------------------------- multisig: actions
    function _execSetTGE(uint256 tge) private {
        require(tgeTime == 0, "Vesting: TGE already set");
        require(tge >= block.timestamp, "Vesting: TGE in past");
        require(token.balanceOf(address(this)) >= totalSupplyUnits, "Vesting: not fully funded");
        tgeTime = tge;
        emit TGESet(tge);
    }

    function _execAddAllocations(uint8 b, address[] memory who, uint256[] memory amts) private {
        uint256 sum;
        for (uint256 i = 0; i < who.length; i++) {
            require(who[i] != address(0), "Vesting: zero beneficiary");
            require(amts[i] > 0, "Vesting: zero amount");
            allocationOf[b][who[i]] = allocationOf[b][who[i]].add(amts[i]);
            sum = sum.add(amts[i]);
            emit AllocationAdded(b, who[i], amts[i]);
        }
        allocatedTotal[b] = allocatedTotal[b].add(sum);
        require(allocatedTotal[b] <= buckets[b].amount, "Vesting: exceeds bucket");
    }

    function _execTreasuryRelease(uint8 b, address to, uint256 amt) private {
        require(amt <= treasuryAvailable(b), "Vesting: exceeds vested");
        treasuryReleased[b] = treasuryReleased[b].add(amt);
        require(token.transfer(to, amt), "Vesting: transfer failed");
        emit TreasuryReleased(b, to, amt);
    }

    function _execReplaceSigner(address o, address n) private {
        require(isSigner[o], "Vesting: old not signer");
        require(n != address(0) && !isSigner[n], "Vesting: bad new signer");
        require(n != address(this) && n != address(token), "Vesting: invalid signer");
        for (uint256 i = 0; i < SIGNER_COUNT; i++) {
            if (_signers[i] == o) { _signers[i] = n; break; }
        }
        isSigner[o] = false;
        isSigner[n] = true;
        emit SignerReplaced(o, n);
    }

    function _execRollAToB(uint256 amt) private {
        require(tgeTime == 0, "Vesting: TGE already set");
        require(amt <= unallocated(PRIVATE_A), "Vesting: exceeds unallocated A");
        buckets[PRIVATE_A].amount = buckets[PRIVATE_A].amount.sub(amt);
        buckets[PRIVATE_B].amount = buckets[PRIVATE_B].amount.add(amt);
        emit PrivateRolled(amt);
    }

    function _execReleaseUnsold(uint8 b, address to, uint256 amt) private {
        require(tgeTime != 0 && block.timestamp >= tgeTime.add(UNSOLD_LOCK), "Vesting: unsold still locked");
        require(amt <= unallocated(b), "Vesting: exceeds unsold");
        buckets[b].amount = buckets[b].amount.sub(amt);
        require(token.transfer(to, amt), "Vesting: transfer failed");
        emit UnsoldReleased(b, to, amt);
    }

    // ---------------------------------------------------------------- views
    function getSigners() external view returns (address[SIGNER_COUNT] memory) {
        return _signers;
    }

    function getProposal(uint256 id) external view returns (
        uint8 action, bytes memory data, address proposer, uint256 createdAt, bool executed, uint256 confirmations
    ) {
        Proposal storage p = _proposals[id];
        return (p.action, p.data, p.proposer, p.createdAt, p.executed, confirmationCount(id));
    }
}
