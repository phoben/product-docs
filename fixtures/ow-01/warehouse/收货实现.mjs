// 隔离样例的普通仓收货服务，A 仓累计口径另见业务约定。
export const ordinaryWarehouseOveragePercent = 10;

export function canReceiveOrdinaryWarehouse(orderedUnits, incomingUnits) {
  return incomingUnits * 100 <= orderedUnits * (100 + ordinaryWarehouseOveragePercent);
}
