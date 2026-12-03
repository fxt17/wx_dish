# 厨房数据同步：部署与验证

## 本次行为

登录并绑定厨房后自动连接同步。空厨房与有数据的厨房使用相同界面和功能；同步失败不禁用新增、编辑、搜索、分类管理、购物车或骰子。

- 修改先写入本地缓存，约 700 毫秒后合并上传连续操作。
- 前台约每 15 秒检查其他成员的更新；返回前台立即检查。“我的 → 数据同步”可手动重试。
- 编辑菜品、编辑食材、分类管理或骰子设置期间暂缓网络同步，避免刷新覆盖草稿；本地保存仍然执行，离开编辑状态后继续同步。
- 菜品、食材、分类、购物车数量、已提交菜单、缺料/待消耗清单、骰子设置共享。骰子在屏幕上的位置仍是设备自己的偏好。
- 删除最后一条记录会上传空数组，不会被当作“无数据可保存”。
- 断网时保留本机修改。重新登录同一账号、同一厨房后继续同步。登录身份仍须由云端确认，本功能不改变登录流程。

## 部署

1. 确认客户端云环境为 `cloud1-d1g20bvre49cb67cb`，且登录、厨房关系的云函数使用同一环境。
2. 在开发者工具中右键 `cloudfunctions/kitchens`，选择“上传并部署：云端安装依赖（不上传 node_modules）”。必须包含新增的 `sync.js`。这是更新已有函数，不是新建同名函数。
3. 本次同步接口只增加在 `kitchens` 中：`getData`、`saveData`。本次没有修改 `login` 云函数，不需要额外创建数据库集合，仍使用现有的 `users`、`kitchens`。
4. `users`、`kitchens` 不应开放客户端直接写入：所有业务读写经云函数校验当前微信身份、用户的厨房绑定与厨房成员列表。若配置自定义数据库权限，客户端读写均可设为 `false`，管理端云函数负责读写。
5. 云存储需允许用户上传自己的文件，可以保持“仅创建者读写”。成员读取共享图片时，由同步云函数核对厨房成员资格后生成临时链接，无须把所有图片改为公开可读。参见 [云存储安全规则](https://docs.cloudbase.net/storage/security-rules)。
6. 重新编译小程序并登录。在“我的 → 数据同步”确认显示“已同步”。

上述部署和权限配置尚未由代码修改自动应用到云环境。

## 数据格式与并发处理

共享数据继续放在 `kitchens/{kitchenId}` 文档的以下顶层字段中：

| 字段 | 内容 |
| --- | --- |
| `dishes` | 菜谱、评价、购物车数量 `dishCount` |
| `ingredients` | 冰箱库存 |
| `orderList` | 已提交菜品快照 |
| `consumeList` / `shortageList` | 待消耗与缺少食材 |
| `dishCategories` / `ingredientCategories` | 分类及顺序 |
| `randomDishSettings` | 骰子规则、是否仅当季 |
| `dataRevision` | 业务数据版本，旧文档按 0 处理 |
| `syncSchema` | 首次保存后为 1 |

保存使用事务检查成员关系和 `dataRevision`，只更新上述业务字段，不覆盖厨房名称、成员等元信息。事务行为参见 [官方事务文档](https://docs.cloudbase.net/database/transaction)。

客户端对比“上次云端数据、本机数据、当前云端数据”进行合并：不同菜品、同一菜品的独立字段可自动合并；删除与编辑同一菜品、同一字段的不同修改会产生冲突。库存与订单清单作为整体处理，避免出现部分扣库存或半份订单。

发生冲突时，本机内容不会被自动丢弃。在“我的 → 数据同步”选择保留云端或本机版本，并确认。选择前会保存本机恢复副本；确认后仍再次检查云端版本，不能绕过并发检测。

本地缓存键为 `kitchen_sync_v1:{userId}:{kitchenId}`，包含基线、版本和当前本机数据。冲突副本在同一键后追加 `:conflict-backup`。缓存按账号和厨房隔离，退出登录不删除待同步修改。

选择图片后先保存到本机持久文件，再上传到 `kitchens/{kitchenId}/...`，云端只保存文件编号。临时图片链接、当季标识、过期提示等显示字段不作为业务数据上传。云端仅为当前厨房路径下的文件签发链接。

## 验证步骤

1. 空厨房添加分类、第一道菜、第一项食材，确认仍能正常搜索和编辑。
2. 等待“已同步”，退出登录并重新登录，确认菜谱、库存、分类存在。
3. 添加购物车数量、提交菜单、修改骰子设置，再重新登录核对。
4. 删除全部菜品/食材，等待同步后重新登录，确认仍为空列表且所有入口可用。
5. 断网修改数据，恢复网络后点击同步，确认待同步内容保留。
6. 两名**已绑定同一厨房**的成员分别修改不同菜品，确认另一端出现更新；同时修改同一道菜的名称，确认出现冲突处理入口。
7. 上传图片，确认另一成员能显示图片；退出厨房后，云函数应拒绝该账号继续读取或保存厨房数据。

双账号验证时，由第一位成员在“我的”点击厨房名称，展示小程序码或点击“邀请微信好友”。第二个账号登录并确认加入，随后两个账号可验证同厨房的数据同步。

本地自动测试使用内存数据库、模拟网络和图片上传，不连接真实云环境：

```powershell
node --test tests/kitchen-sync.test.js tests/kitchen-create.test.js tests/login-routing.test.js tests/login-cloud.test.js
```

本次采用单厨房文档保存，应用层限制单次数据体积为 700 KiB。较大菜谱库需要后续拆分集合/分页同步；图片本体存储在云存储，不计入该数据体积。未实现图片垃圾回收，删除菜品不会立即删除云文件，避免破坏其他订单快照中的图片引用。

## 修改文件与位置

| 文件 | 位置与用途 |
| --- | --- |
| `cloudfunctions/kitchens/index.js` | `exports.main`：分派 `getData` / `saveData` |
| `cloudfunctions/kitchens/sync.js`（新增） | 校验身份、校验数据、事务读写、版本冲突、共享图片链接 |
| `miniprogram/utils/kitchenSync.js`（新增） | `start/mark/run/resolveConflict/stop`：缓存、上传、下载、重试及会话隔离 |
| `miniprogram/utils/syncSnapshot.js`（新增） | 数据清理、三方合并与图片遍历 |
| `miniprogram/utils/kitchenImage.js`（新增） | 选择图片后的本机持久保存 |
| `miniprogram/utils/recordId.js`（新增） | 跨设备新增记录编号 |
| `miniprogram/app.js` | `getKitchenSync`、登录会话清理、前后台生命周期 |
| `miniprogram/pages/login/login.js` | 登录成功后启动同步 |
| `miniprogram/pages/kitchenEntry/kitchenEntry.js` | 创建/恢复厨房后启动同步 |
| `miniprogram/pages/mine/mine.js`、`.wxml` | 同步状态、手动重试、冲突版本选择 |
| `miniprogram/pages/menu/menu.js`、`.wxml` | 菜品/购物车修改保存、列表刷新、共享骰子设置、图片链接 |
| `miniprogram/pages/fridge/fridge.js`、`.wxml` | 订单/库存修改保存、列表刷新、图片链接 |
| `miniprogram/pages/editDish/editDish.js`、`.wxml` | 保存后排队同步、持久图片、记录编号 |
| `miniprogram/pages/editIngredient/editIngredient.js`、`.wxml` | 保存后排队同步、持久图片、记录编号 |
| `miniprogram/pages/detailDish/detailDish.js`、`.wxml` | 删除、评价、购物车修改同步；远端删除后返回列表；图片链接 |
| `miniprogram/pages/detailIngredient/detailIngredient.js`、`.wxml` | 同步更新详情、兼容新编号、远端删除后返回列表、图片链接 |
| `miniprogram/pages/categoriesManagement/categoriesManagement.js` | 增删改、排序后立即保存，页面隐藏时也保存 |
| `miniprogram/utils/category.js` | 应用共享分类、分类变更通知同步 |
| `miniprogram/utils/ingredient.js` | 缺料/消耗清单重新计算后通知同步 |
| `miniprogram/components/randomDishPicker/randomDishPicker.js` | 接收共享设置，保存时写全局并通知同步 |
| `miniprogram/components/counter/counter.js` | 同时支持旧数字编号与跨设备字符串编号 |
| `miniprogram/components/cart/cart.wxml`、`shoppingCart/shoppingCart.wxml` | 使用共享图片临时链接 |
| `tests/kitchen-sync.test.js`（新增） | 客户端同步、恢复、冲突、会话与图片测试 |
| `tests/kitchen-create.test.js` | 增加云端同步权限、并发、回滚测试 |
| `tests/login-routing.test.js` | 隔离路由测试与真实后台调度 |

本次未修改云端线上数据、部署环境、数据库权限、存储权限或 `login` 云函数源码。
