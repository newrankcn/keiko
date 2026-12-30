# 合成文档样本

- `sample.pdf` 是手工生成的三页 PDF：第 1 页包含多段 `first` 字样供续读测试，第 2 页为 `second`，第 3 页只有图形，无文字。`locked.pdf` 是用 PDFKit 对同一份样本设置打开口令后导出的副本，只用于确认拒绝受保护文件。
- `sample.xlsx` 和 `sample.xls` 是用 SheetJS CE 0.20.3 生成的同一份虚构工作簿（生成样本不用来解析用户文件，不是项目依赖）。首表 `Summary` 的 A1 为 `Overview`；`Report` 的 C4 为 `detail`，D4 为 `42`，E4 为公式 `3+3` 的缓存值 `6`，D6 为 `another`，C7 为 `last`，其余为空。
- `not-a-workbook.zip` 只包含 `notes.txt`，用于确认通用 ZIP 即使改名为 `.xlsx` 也不能提交。
