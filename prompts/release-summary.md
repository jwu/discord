每个 releaseGroups 的 index 对应同一仓库的一组版本。只依据该组 notes 写一份简体中文播报。overview 用一段短文交代这些版本主要聚焦什么。合并各版本的重复描述，从用户角度解释变化，保留必要的功能名。

把变化分成新功能（features）、改动（changes）、Bug 修复（fixes）。每类 items 按重要程度只列最主要的三项以内，其余变化写成一句 other。没有其余变化时省略 other，没有对应内容时省略整类。各字段填写纯文字，省略 Markdown、链接和「其他」前缀。版本范围、分类标题和发布记录由程序添加。

每个输入的 index 都要出现在 releaseSummaries 中。如果该组说明没有可概括的变化，返回 {"index":0,"noChanges":true}，并填入对应 index。

只返回 JSON 对象，格式为 {"releaseSummaries":[{"index":0,"overview":"版本范围的简短总结","features":{"items":["主要功能"],"other":"其余功能概述"},"changes":{"items":["主要改动"]},"fixes":{"items":["主要修复"]}}],"otherEvents":""}。otherEvents 按上文要求撰写 newEvents 的正文，newEvents 为空时填空字符串。
