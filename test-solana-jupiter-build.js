'use strict';
const assert=require('node:assert/strict');
const {AddressLookupTableAccount,ComputeBudgetProgram,Keypair,PublicKey,SystemProgram,VersionedTransaction}=require('@solana/web3.js');
const {buildNativeSolFeeInstruction}=require('./solana-native-fee');
const {assembleAndSimulateJupiterBuild,DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS}=require('./solana-jupiter-build');
let passed=0;
async function test(fn,label){await fn();passed++;console.log('PASS',label);}
function providerInstruction(ix){return{programId:ix.programId.toBase58(),accounts:ix.keys.map(k=>({pubkey:k.pubkey.toBase58(),isSigner:k.isSigner,isWritable:k.isWritable})),data:ix.data.toString('base64')};}
function makeBuild(){const program=Keypair.generate().publicKey,blockhash=Keypair.generate().publicKey.toBytes();return{blockhashWithMetadata:{blockhash:Array.from(blockhash),lastValidBlockHeight:123456},addressesByLookupTableAddress:{},computeBudgetInstructions:[providerInstruction(ComputeBudgetProgram.setComputeUnitPrice({microLamports:250000}))],setupInstructions:[],swapInstruction:{programId:program.toBase58(),accounts:[],data:''},cleanupInstruction:null,otherInstructions:[],tipInstruction:null};}
async function main(){
 const payer=Keypair.generate().publicKey.toBase58(),feeWallet=Keypair.generate().publicKey.toBase58();
 let simulationCalls=0,lastSimulated=null;
 const connection={simulateTransaction:async(tx,options)=>{simulationCalls++;lastSimulated=tx;assert.ok(tx instanceof VersionedTransaction);assert.equal(options.replaceRecentBlockhash,true);return{value:{err:null,unitsConsumed:250000}};}};
 await test(async()=>{const result=await assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection});assert.equal(result.computeUnitLimit,300000);assert.equal(result.simulatedComputeUnits,250000);assert.equal(result.priorityFeeMicroLamports,String(DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS));assert.equal(result.lastValidBlockHeight,123456);assert.ok(VersionedTransaction.deserialize(Buffer.from(result.serializedTransaction,'base64')));assert.equal(simulationCalls,1);},'swap builds are simulated and priority price is capped');
 await test(async()=>{
  const lookupKey=Keypair.generate().publicKey;
  const addresses=[Keypair.generate().publicKey,Keypair.generate().publicKey];
  const table=new AddressLookupTableAccount({key:lookupKey,state:{
    deactivationSlot:18446744073709551615n,lastExtendedSlot:0,
    lastExtendedSlotStartIndex:0,authority:undefined,addresses
  }});
  const build=makeBuild();
  build.addressesByLookupTableAddress={[lookupKey.toBase58()]:addresses.map(x=>x.toBase58())};
  let lookups=0;
  const conn={...connection,async getAddressLookupTable(key,config){
    lookups++;assert.equal(key.toBase58(),lookupKey.toBase58());assert.equal(config.commitment,'confirmed');
    return {value:table};
  }};
  await assembleAndSimulateJupiterBuild({build,taker:payer,connection:conn});
  assert.equal(lookups,1);
 },'lookup table addresses are loaded from confirmed on-chain state');
 await test(async()=>{
  const lookupKey=Keypair.generate().publicKey;
  const actual=[Keypair.generate().publicKey];
  const supplied=Keypair.generate().publicKey;
  const table=new AddressLookupTableAccount({key:lookupKey,state:{
    deactivationSlot:18446744073709551615n,lastExtendedSlot:0,
    lastExtendedSlotStartIndex:0,authority:undefined,addresses:actual
  }});
  const build=makeBuild();
  build.addressesByLookupTableAddress={[lookupKey.toBase58()]:[supplied.toBase58()]};
  const calls=simulationCalls;
  const conn={...connection,async getAddressLookupTable(){return {value:table};}};
  await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection:conn}),
    e=>e.code==='JUPITER_BUILD_LOOKUP_TABLE_CONTENT_MISMATCH');
  assert.equal(simulationCalls,calls);
 },'provider lookup-table contents cannot differ from on-chain addresses');
 await test(async()=>{
  const lookupKey=Keypair.generate().publicKey;
  const table=new AddressLookupTableAccount({key:lookupKey,state:{
    deactivationSlot:123n,lastExtendedSlot:0,
    lastExtendedSlotStartIndex:0,authority:undefined,addresses:[]
  }});
  const build=makeBuild();build.addressesByLookupTableAddress={[lookupKey.toBase58()]:[]};
  const conn={...connection,async getAddressLookupTable(){return {value:table};}};
  await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection:conn}),
    e=>e.code==='JUPITER_BUILD_LOOKUP_TABLE_INACTIVE');
 },'deactivated lookup tables are rejected');

 await test(async()=>{const result=await assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection,maxComputeUnitPriceMicroLamports:500000});assert.equal(result.priorityFeeMicroLamports,'250000');},'provider priority price below cap is preserved');
 await test(async()=>{const fee=buildNativeSolFeeInstruction({taker:payer,feeWallet,baseAmountLamports:'1000000000'});await assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection,nativeFee:fee,feePlacement:'before_swap'});const keys=lastSimulated.message.staticAccountKeys;const ix=lastSimulated.message.compiledInstructions[2];assert.equal(keys[ix.programIdIndex].toBase58(),SystemProgram.programId.toBase58());assert.equal(ix.accountKeyIndexes[0],0);assert.equal(ix.accountKeyIndexes[1],keys.findIndex(k=>k.toBase58()===feeWallet));assert.equal(ix.data.readBigUInt64LE(4),5000000n);},'native fee instruction is included before a SOL-input swap');
 await test(async()=>{const fee=buildNativeSolFeeInstruction({taker:payer,feeWallet,baseAmountLamports:'1000000000'});await assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection,nativeFee:fee,feePlacement:'after_swap'});const keys=lastSimulated.message.staticAccountKeys;const ix=lastSimulated.message.compiledInstructions[3];assert.equal(keys[ix.programIdIndex].toBase58(),SystemProgram.programId.toBase58());},'native fee instruction is included after a SOL-output swap');
 await test(async()=>{const calls=simulationCalls,build=makeBuild();build.setupInstructions=[{programId:Keypair.generate().publicKey.toBase58(),accounts:[],data:''}];await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');assert.equal(simulationCalls,calls);},'provider ATA/setup instructions remain rejected');
 await test(async()=>{const build=makeBuild();build.cleanupInstruction={programId:Keypair.generate().publicKey.toBase58(),accounts:[],data:''};await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');},'provider cleanup instructions remain rejected');
 await test(async()=>{const build=makeBuild();build.otherInstructions=[{programId:Keypair.generate().publicKey.toBase58(),accounts:[],data:''}];await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');},'provider auxiliary instructions remain rejected');
 await test(async()=>{const build=makeBuild();build.tipInstruction={programId:Keypair.generate().publicKey.toBase58(),accounts:[],data:''};await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');},'provider tip instructions remain rejected');
 await test(async()=>{const build=makeBuild();build.swapInstruction.programId=SystemProgram.programId.toBase58();const calls=simulationCalls;await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');assert.equal(simulationCalls,calls);},'top-level System Program account creation is rejected');
 await test(async()=>{const build=makeBuild();build.swapInstruction.programId='ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';const calls=simulationCalls;await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');assert.equal(simulationCalls,calls);},'top-level Associated Token Program ATA creation is rejected');
 await test(async()=>{const build=makeBuild();build.swapInstruction.accounts=[{pubkey:SystemProgram.programId.toBase58(),isSigner:false,isWritable:false}];const calls=simulationCalls;await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');assert.equal(simulationCalls,calls);},'System Program CPI account meta is rejected before simulation');
 await test(async()=>{const build=makeBuild();build.swapInstruction.accounts=[{pubkey:'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',isSigner:false,isWritable:false}];const calls=simulationCalls;await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');assert.equal(simulationCalls,calls);},'Associated Token Program CPI account meta is rejected before simulation');
 await test(async()=>{const build=makeBuild();build.computeBudgetInstructions=[{programId:Keypair.generate().publicKey.toBase58(),accounts:[],data:''}];await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_COMPUTE_BUDGET_INVALID');},'unexpected compute budget program is rejected');
 await test(async()=>{const build=makeBuild();build.swapInstruction.programId='bad';await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_INSTRUCTION_INVALID');},'malformed swap instruction is rejected');
 await test(async()=>{const build=makeBuild();build.blockhashWithMetadata.blockhash=[1,2,3];await assert.rejects(assembleAndSimulateJupiterBuild({build,taker:payer,connection}),e=>e.code==='JUPITER_BUILD_BLOCKHASH_INVALID');},'malformed blockhash is rejected');
 await test(async()=>{const failed={simulateTransaction:async()=>({value:{err:{InstructionError:[0,'Custom']},unitsConsumed:100000}})};await assert.rejects(assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection:failed}),e=>e.code==='JUPITER_BUILD_SIMULATION_FAILED');},'failed simulation is rejected');
 await test(async()=>{const missing={simulateTransaction:async()=>({value:{err:null,unitsConsumed:null}})};await assert.rejects(assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection:missing}),e=>e.code==='JUPITER_BUILD_SIMULATION_UNITS_INVALID');},'missing compute usage is rejected');
 await test(async()=>{const fee=buildNativeSolFeeInstruction({taker:payer,feeWallet,baseAmountLamports:'1000000000'});await assert.rejects(assembleAndSimulateJupiterBuild({build:makeBuild(),taker:payer,connection,nativeFee:fee,feePlacement:'sideways'}),e=>e.code==='JUPITER_BUILD_NATIVE_FEE_INVALID');},'invalid native fee placement is rejected');
 console.log('All '+passed+' Jupiter build tests passed.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
