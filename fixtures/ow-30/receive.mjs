// 每次试验从同一订单与库存起点开始，拒收不会增加库存。
const [percent, cumulative] = process.argv.slice(2).map(Number);
const ordered = 100;
const received = 60;
const initialStock = 60;
const accepted = cumulative <= Math.floor(ordered * (100 + percent) / 100);
const stock = initialStock + (accepted ? cumulative - received : 0);
console.log(JSON.stringify({ accepted, stock }));
