# 负责人引荐与推荐协议

推荐关系按去除首尾空格并转为小写的工作邮箱预留，采购归属按 advertiser_user_id 匹配。邮箱不自动去掉加号标签或点号。共享邮箱、账号更换、同一个人使用多个邮箱需要人工核验，不能仅凭公司名授予权限。只有已核实并匹配的采购账号才能产生可结算记录。客户采购经由他人账号或公司通用账号时，需先核实实际采购人。

## 升级

暂停邮件和推荐结算任务，先备份引荐表。已安装 add-creator-referrals.sql 的数据库执行 lib/db/migrations/referral-contact-v2.sql。核对迁移查询列出的未匹配 thread_id，检查 bin_referral_contact 中未绑定账号的记录。旧表保留供核查。升级前后不能同时运行旧的按公司归属的奖励任务。若工作目录另有未提交的 referral-operations.mjs，保留其独立的候选名单逻辑，避免重叠运行两套奖励发现任务。

同步升级 Web 草稿审批端与邮件 Worker。沿用 BIN_REFERRALS_ENABLED 开关。推荐协议 PDF 存储于 bin_referral_agreement，仅核验后的本人邮箱可收到。发送结果不确定时先核对已发送邮件，勿盲目重发。签约状态不参与计奖。

## 结算

- 执行 node scripts/referral-rewards.mjs sync 生成待核算记录，并为已发布的项目排队发送进度通知。由既有调度器定期调用。
- 核实交付、验收、实际净额和结算凭据后执行 node scripts/referral-rewards.mjs settle EXECUTION_ID SETTLEMENT_REF NET_FEE "YYYY-MM-DD HH:mm:ss"。时间为数据库时区下的实际完成时间。
- 向合作红人付款时，付款方同步向推荐人发起奖励付款。收到银行成功凭据后执行 node scripts/referral-rewards.mjs paid EXECUTION_ID PAYOUT_REF。命令只登记付款，不发起转账。
- 冲销时执行 node scripts/referral-rewards.mjs reverse EXECUTION_ID REVERSAL_REF。实际退款和银行冲正另行对账。
- 进度、核算和付款通知通过推荐发件队列发送。状态 review 或 uncertain 时人工核查。合同确认邮件与推荐资格相互独立。

## 隔离测试

使用本机空白 ref_test，显式设置 TIKTOK_DB_HOST=127.0.0.1、TIKTOK_DB_NAME=ref_test、测试端口和 BIN_REFERRALS_ENABLED=1。依次运行 node scripts/test-creator-guidance.mjs、node scripts/test-creator-referrals.mjs --mysql 和 node scripts/test-referral-contact.mjs。后者使用前一项创建的模拟数据。
