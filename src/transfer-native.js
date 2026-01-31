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
const presetRecipient = config.transfer?.recipient?.trim();
const presetAmountStr = config.transfer?.amount?.toString().trim();
const feeBufferStr = config.transfer?.fee_buffer?.toString().trim() ?? '0.00005';
const feeBufferMultiplierStr =
  config.transfer?.fee_buffer_multiplier?.toString().trim() ?? '1.2';
const payNativeOnly =
  config.transfer?.pay_native_only?.toString().trim().toLowerCase() === 'true';

if (!privateKey) throw new Error('配置缺少 wallet.private_key');
if (!networkName || !rpcUrl || !bundlerUrl) throw new Error('配置缺少 network 信息');
if (!presetRecipient) throw new Error('配置缺少 transfer.recipient');
if (!presetAmountStr) throw new Error('配置缺少 transfer.amount');

const provider = new ethers.JsonRpcProvider(rpcUrl);
const wallet = new ethers.Wallet(privateKey, provider);
const signerAddress = await wallet.getAddress();

const sdk = new GokiteAASDK(networkName, rpcUrl, bundlerUrl);
const aaWalletAddress = sdk.getAccountAddress(signerAddress);
const usePaymaster = !payNativeOnly;
if (!usePaymaster) {
  sdk.config.paymaster = undefined;
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

const showBalances = async () => {
  const [eoaBal, aaBal] = await Promise.all([
    provider.getBalance(signerAddress),
    provider.getBalance(aaWalletAddress)
  ]);
  out('原生余额:');
  out(`- EOA: ${ethers.formatEther(eoaBal)}`);
  out(`- AA : ${ethers.formatEther(aaBal)}`);
  return { eoaBal, aaBal };
};

out('钱包信息:');
out(`EOA: ${signerAddress}`);
out(`AA Wallet: ${aaWalletAddress}`);
await showBalances();

const inputRecipient = (await ask(`收款地址（默认 ${presetRecipient}）: `)).trim();
const recipient = inputRecipient || presetRecipient;
if (recipient === '0x0000000000000000000000000000000000000000') {
  rl.close();
  throw new Error('请在 config/user.ini 中设置有效的 recipient 地址');
}

const inputAmount = (await ask(`转账数量 原生（默认 ${presetAmountStr}）: `)).trim();
const amountStr = inputAmount || presetAmountStr;
const amount = ethers.parseUnits(amountStr, 18);

const minFeeBuffer = ethers.parseUnits(feeBufferStr || '0.00005', 18);
const feeMultiplier = Number(feeBufferMultiplierStr || '1.2');
if (!Number.isFinite(feeMultiplier) || feeMultiplier <= 0) {
  throw new Error('fee_buffer_multiplier 必须是大于 0 的数字');
}

// 估算手续费（用于计算是否需要从 EOA 补足 AA 余额）
let feeBuffer = minFeeBuffer;
let sponsorshipAvailable = false;
if (usePaymaster) {
  const estimate = await sdk.estimateUserOperation(signerAddress, {
    target: recipient,
    value: amount,
    callData: '0x'
  });
  const estimatedFeeBase = BigInt(estimate.totalCostKITE);
  const runtime = readRuntime();
  const lastActualGasCost = runtime.lastActualGasCostNative
    ? BigInt(runtime.lastActualGasCostNative)
    : null;
  const feeBase =
    lastActualGasCost && lastActualGasCost > estimatedFeeBase ? lastActualGasCost : estimatedFeeBase;
  const estimatedFee =
    (feeBase * BigInt(Math.round(feeMultiplier * 100))) / 100n;
  feeBuffer = estimatedFee > minFeeBuffer ? estimatedFee : minFeeBuffer;
  sponsorshipAvailable = estimate.sponsorshipAvailable;
} else {
  const previewUserOp = await sdk.createUserOperation(
    signerAddress,
    { target: recipient, value: amount, callData: '0x' },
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
  const estimatedFeeBase = totalGas * gasEstimate.maxFeePerGas;
  const runtime = readRuntime();
  const lastActualGasCost = runtime.lastActualGasCostNative
    ? BigInt(runtime.lastActualGasCostNative)
    : null;
  const feeBase =
    lastActualGasCost && lastActualGasCost > estimatedFeeBase ? lastActualGasCost : estimatedFeeBase;
  const estimatedFee =
    (feeBase * BigInt(Math.round(feeMultiplier * 100))) / 100n;
  feeBuffer = estimatedFee > minFeeBuffer ? estimatedFee : minFeeBuffer;
}

const confirm = (await ask(`确认转账 ${amountStr} 原生到 ${recipient} ? (y/N): `))
  .trim()
  .toLowerCase();
if (confirm !== 'y') {
  rl.close();
  out('已取消');
  process.exit(0);
}
rl.close();

// 自动充值：如果 AA 余额不足（转账金额 + 动态手续费），从 EOA 补足
const { aaBal: aaBalBefore } = await showBalances();
const feePayInNative = payNativeOnly && !sponsorshipAvailable;
const needed = amount + (feePayInNative ? feeBuffer : 0n);
if (aaBalBefore < needed) {
  const topUp = needed - aaBalBefore;
  out(`AA 余额不足，自动充值 ${ethers.formatEther(topUp)} 原生...`);
  const tx = await wallet.sendTransaction({ to: aaWalletAddress, value: topUp });
  await tx.wait();
  out('充值完成');
} else {
  out('AA 余额充足，无需充值');
}

// 发送转账（AA 账户执行）
const signFunction = async (userOpHash) => wallet.signMessage(ethers.getBytes(userOpHash));
out('发送 AA 原生转账中...');
let result;
if (usePaymaster) {
  const estimate = await sdk.estimateUserOperation(signerAddress, {
    target: recipient,
    value: amount,
    callData: '0x'
  });
  const payToken = payNativeOnly
    ? '0x0000000000000000000000000000000000000000'
    : (estimate.sponsorshipAvailable
      ? '0x0000000000000000000000000000000000000000'
      : '0x0fF5393387ad2f9f691FD6Fd28e07E3969e27e63');
  result = await sdk.sendUserOperationWithPayment(
    signerAddress,
    { target: recipient, value: amount, callData: '0x' },
    estimate.userOp,
    payToken,
    signFunction
  );
} else {
  result = await sdk.sendUserOperationAndWait(
    signerAddress,
    { target: recipient, value: amount, callData: '0x' },
    signFunction
  );
}

if (result?.status?.status === 'success') {
  out('✅ 原生转账成功');
  out(`Transaction hash: ${result.status.transactionHash}`);
  if (result.status.actualGasCost) {
    const actualCost = BigInt(result.status.actualGasCost);
    writeRuntime({ lastActualGasCostNative: actualCost.toString() });
  }
} else {
  out('❌ 原生转账失败');
  out(`Reason: ${result?.status?.reason ?? 'unknown'}`);
  process.exit(1);
}
