# weibo-word｜微博 Word 文档视图

**工作机不方便摸鱼？微博重度依赖也要摸鱼。**

把微博网页版换成 Word 的样子：原来的微博页面收起来，信息流重新排成一份文档。看起来像是在认真工作，实际还在刷微博。

## 效果预览

![微博信息流的 Word 文档视图](assets/screenshot-feed.png)

![未登录时的页面效果](assets/screenshot-login.png)

## 下载

**[下载最新版 weibo-word（ZIP）](https://github.com/coconutjusseu/weibo-word/archive/refs/heads/main.zip)**

下载后解压，安装时选择解压出来的 `weibo-word-main` 文件夹。不要单独下载 JS、CSS 或 `manifest.json`，这些文件需要放在一起使用。

## 安装方式

目前还没有上架扩展商店，需要手动加载一次：

1. 下载上方 ZIP 文件并解压。
2. 打开 Chrome 或 Edge，在地址栏输入：
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
3. 打开右上角的**开发者模式**。
4. 点击**加载已解压的扩展程序**。
5. 选择刚刚解压的 `weibo-word-main` 文件夹。注意：要选打开后能直接看到 `manifest.json` 的那一层，不是里面的 `popup` 或 `assets` 文件夹。
6. 安装完成后登录微博网页版，刷新页面即可。

## 怎么用

- 打开微博信息流，页面会自动切换成 Word 风格的文档视图。
- 顶部可以切换「关注」「特别关注」「最新」「好友圈」。
- 图片、视频会折叠成附件，点击附件名称可以预览。
- 按 `Alt + X`，在文档视图和微博原页面之间切换。
- 按 `Alt + B`，显示或关闭预设的工作计划页面。
- `Alt + Q` 定位搜索框；`Alt + L` 尝试加载更多内容；`Esc` 关闭附件预览。

## 更新版本

重新下载最新版 ZIP，解压后用新文件覆盖原来的扩展文件夹；再打开扩展管理页面，找到 Weibo Document View，点击**重新加载**，最后刷新微博页面。

## 使用说明

- 需要桌面版 Chrome、Edge 等 Chromium 内核浏览器，暂不支持手机端。
- 目前主要适用于微博信息流，其他页面不一定会切换成文档视图。
- 页面内容取决于微博当前实际加载出来的内容；微博改版也可能导致识别异常。
- 这只是网页显示效果的变化，不会隐藏微博网址、网络请求、访问记录或公司设备监控，也不是真正的隐身工具。
- 扩展读取当前微博页面内容并在本机重新排版；代码没有实现向第三方服务器上传微博内容或遥测统计的功能。

## 参考项目

项目参考了以下作品的部分实现思路，并结合自己的使用需求做了调整：

- [BiliShu](https://github.com/Jack-Cherish/BiliShu)
- [threads-excel-camouflage](https://github.com/bujue3709/threads-excel-camouflage)

## 版本

当前版本：**1.10.3**

[查看版本更新记录](CHANGELOG.md)。
