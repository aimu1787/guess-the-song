/* 版本号的唯一手写处（ADR-0027）。
 *
 * 页面（index.html / solo.html / bid.html）、服务端（serve.mjs）、发版脚本（tools/ 下的生成器）
 * 都从这里读版本号 —— 谁也别再在自己的文件里写一份。
 *
 * 为什么要收成一处：以前 index.html 和 serve.mjs 各写一份，改版本要改两处，
 * 漏一处就出现「页面写着 v0.1.0、服务端说 v0.0.9」这种对不上的情况，
 * 而且只有真跑起来对着看才发现得了。
 *
 * package.json 里的 version 不由这里生成（发版时不想跑脚本），而是有一条测试断言两边相等，
 * 见 test/gts45-release.test.mjs。
 */
export const APP_VERSION = '0.1.0';
