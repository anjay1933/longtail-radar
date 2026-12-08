import { scorePool } from '../server.mjs';
const deep = scorePool({reserve_in_usd:'2000000',volume_usd:{h24:'1500000'},fdv_usd:'20000000',
 transactions:{h24:{buyers:900,sellers:800,unique_traders:1500}},pool_created_at:new Date(Date.now()-864e5*90).toISOString()});
const trap = scorePool({reserve_in_usd:'8000',volume_usd:{h24:'400000'},fdv_usd:'5000000',
 transactions:{h24:{buyers:30,sellers:90,unique_traders:100}},pool_created_at:new Date().toISOString()});
console.assert(deep.klass==='Deep'&&deep.score>=75,'deep pool must score Deep',deep);
console.assert(trap.klass==='Trap'&&trap.flags.includes('PAPER_LIQUIDITY'),'trap pool',trap);
console.log('smoke OK',deep.score,deep.klass,'/',trap.score,trap.klass,trap.flags.join(','));
