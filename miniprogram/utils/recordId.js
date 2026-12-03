// 跨设备创建时避免仅用毫秒时间戳造成编号碰撞。此编号不用于身份验证。
function createRecordId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
}
module.exports = { createRecordId };
