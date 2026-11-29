// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IPool {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256, int256);
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256, uint256);
    function burn(int24 tickLower, int24 tickUpper, uint128 amount) external returns (uint256, uint256);
    function collect(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount0Requested,
        uint128 amount1Requested
    ) external returns (uint128, uint128);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Fork-test helper: swaps and adds or removes liquidity in a Uniswap v3 pool for its owner,
/// who pays from an allowance.
contract Swapper {
    address private immutable owner;
    address private transient pool; // the pool in use, for its callback only

    constructor(address owner_) {
        require(owner_ != address(0), "no owner");
        owner = owner_;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not the owner");
        _;
    }

    function swap(address pool_, bool zeroForOne, int256 amount)
        external
        onlyOwner
        returns (int256 amount0, int256 amount1)
    {
        uint160 limit = zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341;
        require(pool_ != address(0), "no pool");
        pool = pool_;
        (amount0, amount1) = IPool(pool_).swap(owner, zeroForOne, amount, limit, "");
    }

    function mint(address pool_, int24 tickLower, int24 tickUpper, uint128 liquidity) external onlyOwner {
        require(pool_ != address(0), "no pool");
        pool = pool_;
        IPool(pool_).mint(address(this), tickLower, tickUpper, liquidity, "");
    }

    function burn(address pool_, int24 tickLower, int24 tickUpper, uint128 liquidity) external onlyOwner {
        IPool(pool_).burn(tickLower, tickUpper, liquidity);
        IPool(pool_).collect(owner, tickLower, tickUpper, type(uint128).max, type(uint128).max);
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata) external {
        require(msg.sender == pool, "not the pool in use");
        // Each amount is checked above zero before the cast.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (amount0 > 0) pay(IPool(pool).token0(), uint256(amount0));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (amount1 > 0) pay(IPool(pool).token1(), uint256(amount1));
    }

    function uniswapV3MintCallback(uint256 amount0, uint256 amount1, bytes calldata) external {
        require(msg.sender == pool, "not the pool in use");
        if (amount0 > 0) pay(IPool(pool).token0(), amount0);
        if (amount1 > 0) pay(IPool(pool).token1(), amount1);
    }

    function pay(address token, uint256 amount) private {
        // The owner set this contract up and approved it; only the pool in use is paid.
        // forge-lint: disable-next-line(arbitrary-send-erc20)
        require(IERC20(token).transferFrom(owner, pool, amount));
    }
}
