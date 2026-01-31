import fs from 'node:fs';
import readline from 'node:readline';
import ini from 'ini';
import { ethers } from 'ethers';
import { GokiteAASDK } from 'gokite-aa-sdk';

const QUIET = true;
const out = (msg) => process.stdout.write(`${msg}\n`);
if (QUIET) {
  console.log = () => {};
}
const printErrorType = (err) => {
  const type = err?.type || err?.code || err?.name || 'UNKNOWN';
  console.error(`ERROR_TYPE: ${type}`);
  if (err?.message) console.error(`ERROR_MESSAGE: ${err.message}`);
  if (err?.code !== undefined) console.error(`ERROR_CODE: ${err.code}`);
  if (err?.details) {
    try {
      console.error(`ERROR_DETAILS: ${JSON.stringify(err.details)}`);
    } catch {
      console.error('ERROR_DETAILS: [unserializable]');
    }
  }
  try {
    console.error('ERROR_RAW:', err);
  } catch {
    // ignore
  }
};

const safeStringify = (value) =>
  JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
process.on('unhandledRejection', (err) => {
  printErrorType(err);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  printErrorType(err);
  process.exit(1);
});

const runtimePath = 'config/runtime.json';
const readRuntime = () => {
  if (!fs.existsSync(runtimePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(runtimePath, 'utf-8'));
  } catch {
    return {};
  }
};
const writeRuntime = (data) => {
  fs.writeFileSync(runtimePath, JSON.stringify(data, null, 2));
};

const configPath = 'config/user.ini';
if (!fs.existsSync(configPath)) {
  throw new Error(`找不到配置文件: ${configPath}`);
}

const config = ini.parse(fs.readFileSync(configPath, 'utf-8'));

const privateKey = config.wallet?.private_key?.trim();
const networkName = config.network?.network_name?.trim();
const rpcUrl = config.network?.rpc_url?.trim();
const bundlerUrl = config.network?.bundler_url?.trim();

if (!privateKey) throw new Error('配置缺少 wallet.private_key');
if (!networkName || !rpcUrl || !bundlerUrl) throw new Error('配置缺少 network 信息');

const payNativeOnly =
  config.transfer?.pay_native_only?.toString().trim().toLowerCase() === 'true';
const withdrawThresholdStr = config.transfer?.withdraw_threshold?.toString().trim() ?? '0';
const withdrawAll = config.transfer?.withdraw_all?.toString().trim().toLowerCase() === 'true';
const forceWithdrawToThreshold =
  !withdrawAll &&
  config.transfer?.force_withdraw_to_threshold?.toString().trim().toLowerCase() === 'true';
const feeBufferStr = config.transfer?.fee_buffer?.toString().trim() ?? '0.00005';
const feeBufferMultiplierStr =
  config.transfer?.fee_buffer_multiplier?.toString().trim() ?? '1.2';

const provider = new ethers.JsonRpcProvider(rpcUrl);
const wallet = new ethers.Wallet(privateKey, provider);
const signerAddress = await wallet.getAddress();

const sdk = new GokiteAASDK(networkName, rpcUrl, bundlerUrl);
const aaWalletAddress = sdk.getAccountAddress(signerAddress);
const usePaymaster = !payNativeOnly;
if (!usePaymaster) {
  // Disable paymaster for native-only payments to avoid paymaster validation reverts.
  sdk.config.paymaster = undefined;
}

const minFeeBuffer = ethers.parseUnits(feeBufferStr || '0.00005', 18);
const feeMultiplier = Number(feeBufferMultiplierStr || '1.2');
if (!Number.isFinite(feeMultiplier) || feeMultiplier <= 0) {
  throw new Error('fee_buffer_multiplier 必须是大于 0 的数字');
}

const withdrawThreshold = ethers.parseUnits(withdrawThresholdStr || '0', 18);
const effectiveWithdrawThreshold = withdrawAll ? 0n : withdrawThreshold;

const aaBal = await provider.getBalance(aaWalletAddress);

out('钱包信息:');
out(`EOA: ${signerAddress}`);
out(`AA Wallet: ${aaWalletAddress}`);
out(`AA 原生余额: ${ethers.formatEther(aaBal)}`);
out(
  `提现后保留: ${withdrawAll ? '0 (withdraw_all=true)' : `${withdrawThresholdStr} 原生`}`
);

if (aaBal <= effectiveWithdrawThreshold) {
  out('AA 余额低于或等于阈值，无需提现');
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

// 预估提现手续费并预留（仅在手续费由原生币支付时需要）
let previewFeeBase = 0n;
let sponsorshipAvailable = false;
if (usePaymaster) {
  const previewEstimate = await sdk.estimateUserOperation(signerAddress, {
    target: signerAddress,
    value: aaBal,
    callData: '0x'
  });
  previewFeeBase = BigInt(previewEstimate.totalCostKITE);
  sponsorshipAvailable = previewEstimate.sponsorshipAvailable;
} else {
  // Estimate without paymaster by building a userOp and asking the bundler for gas.
  const previewUserOp = await sdk.createUserOperation(
    signerAddress,
    { target: signerAddress, value: aaBal, callData: '0x' },
    undefined,
    undefined,
    undefined
  );
  const dummySignature =
    '0x59c044382c5418739ef913865b05f60050f8e587041548215aa595816dfbe77b' +
    '26408ebd368bc51be61008aaef7b9b87479c91f9c297caf1e33e8c3b2de69a3b1c';
  const previewUserOpForEstimate = {
    ...previewUserOp,
    signature: dummySignature,
    paymasterAndData: previewUserOp.paymasterAndData || '0x'
  };
  const gasEstimate = await sdk.provider.estimateUserOperationGas(
    previewUserOpForEstimate,
    sdk.config.entryPoint
  );
  const totalGas =
    gasEstimate.callGasLimit + gasEstimate.verificationGasLimit + gasEstimate.preVerificationGas;
  previewFeeBase = totalGas * gasEstimate.maxFeePerGas;
}
const runtime = readRuntime();
const lastActualGasCostNative = runtime.lastActualGasCostNative
  ? BigInt(runtime.lastActualGasCostNative)
  : null;
const previewFeeBasis =
  lastActualGasCostNative && lastActualGasCostNative > previewFeeBase
    ? lastActualGasCostNative
    : previewFeeBase;
const previewFee =
  (previewFeeBasis * BigInt(Math.round(feeMultiplier * 100))) / 100n;
const previewFeeBuffer = previewFee > minFeeBuffer ? previewFee : minFeeBuffer;

const feePayInNative = payNativeOnly && !sponsorshipAvailable;
const reserved = feePayInNative
  ? effectiveWithdrawThreshold + previewFeeBuffer
  : effectiveWithdrawThreshold;

const withdrawAmount = aaBal - reserved;
if (
  forceWithdrawToThreshold &&
  feePayInNative &&
  previewFeeBuffer > aaBal - effectiveWithdrawThreshold
) {
  out('AA 余额不足以覆盖提现手续费，强制提现将失败，跳过提现');
  process.exit(0);
}
if (withdrawAmount <= 0n) {
  out('AA 余额不足以覆盖提现手续费与阈值，跳过提现');
  const [eoaBalAfter, aaBalAfter] = await Promise.all([
    provider.getBalance(signerAddress),
    provider.getBalance(aaWalletAddress)
  ]);
  out('当前余额:');
  out(`- EOA: ${ethers.formatEther(eoaBalAfter)}`);
  out(`- AA : ${ethers.formatEther(aaBalAfter)}`);
  process.exit(0);
}

out(
  `提现到 EOA: ${ethers.formatEther(withdrawAmount)} (保留 ${ethers.formatEther(reserved)})`
);
const confirm = (await ask(
  `确认提现 ${ethers.formatEther(withdrawAmount)} 原生到 EOA？(y/N): `
))
  .trim()
  .toLowerCase();
rl.close();
if (confirm !== 'y') {
  out('已取消');
  process.exit(0);
}

const signFunction = async (userOpHash) => wallet.signMessage(ethers.getBytes(userOpHash));

out('发送提现中...');
let result;
if (usePaymaster) {
  const estimate = await sdk.estimateUserOperation(signerAddress, {
    target: signerAddress,
    value: withdrawAmount,
    callData: '0x'
  });
  const payToken = payNativeOnly
    ? '0x0000000000000000000000000000000000000000'
    : (estimate.sponsorshipAvailable
      ? '0x0000000000000000000000000000000000000000'
      : '0x0fF5393387ad2f9f691FD6Fd28e07E3969e27e63');

  result = await sdk.sendUserOperationWithPayment(
    signerAddress,
    { target: signerAddress, value: withdrawAmount, callData: '0x' },
    estimate.userOp,
    payToken,
    signFunction
  );
} else {
  result = await sdk.sendUserOperationAndWait(
    signerAddress,
    { target: signerAddress, value: withdrawAmount, callData: '0x' },
    signFunction
  );
}

if (result?.status?.status === 'success') {
  out('✅ 提现成功');
  out(`Transaction hash: ${result.status.transactionHash}`);
  if (result.status.actualGasCost) {
    const actualCost = BigInt(result.status.actualGasCost);
    writeRuntime({ lastActualGasCostNative: actualCost.toString() });
  }

  const [eoaBalAfter, aaBalAfter] = await Promise.all([
    provider.getBalance(signerAddress),
    provider.getBalance(aaWalletAddress)
  ]);
  out('提现后余额:');
  out(`- EOA: ${ethers.formatEther(eoaBalAfter)}`);
  out(`- AA : ${ethers.formatEther(aaBalAfter)}`);
} else {
  out('❌ 提现失败');
  out(`Reason: ${result?.status?.reason ?? 'unknown'}`);
  process.exit(1);
}
