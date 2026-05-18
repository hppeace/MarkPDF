# MarkPDF

在网页选择或拖入 PDF 时，先调用 MinerU 转成 Markdown，再把上传文件替换为同名 `.md`。

## 安装

1. 打开 `chrome://extensions`，Edge 使用 `edge://extensions`。
2. 开启“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择 `MarkPDF/`。

## 使用

1. 点击扩展图标，开启“自动拦截 PDF 上传”。
2. 在 AI 聊天网页上传或拖入 PDF。
3. 等待转换完成，扩展会自动把 Markdown 交给网页上传。

默认使用 MinerU Agent 轻量解析，无需 Token。需要更大文件或更高精度时，可切换到“精准解析”并填写 MinerU API Token。

## 注意

- PDF 会上传到 MinerU 服务解析，请确认文件允许上传到第三方服务。
- 修改代码后，需要在扩展管理页重新加载插件，并刷新目标网页。
- MinerU不支持VPN, 请在 VPN 软件里把这些域名设为直连：`mineru.net`、`openxlab.org.cn`、`aliyuncs.com`、`myqcloud.com`、`qcloud.com`。

MinerU API 文档：https://mineru.net/apiManage/docs
