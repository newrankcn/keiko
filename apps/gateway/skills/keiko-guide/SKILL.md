---
name: keiko-guide
description: 说明 Keiko 的功能和用法。用户询问如何使用 Keiko、设置助手名称或职责、称呼与长期回复偏好、管理记忆、配置模型或消息渠道时使用；包括“设置一下助手”“以后叫你小葵”“叫我阿杰”。普通任务中的临时角色与输出要求不触发档案设置。
---

# Keiko 使用指南

Keiko 是本地 Agent 服务，可以接收任务、调用模型并在授权范围内执行工具，支持桌面聊天、消息渠道、审批和中断恢复。可执行的功能以当前 Run 的工具、配置和权限为准。

根据用户当前问题，只读取对应专题；不预先加载全部参考：

- 设置助手、修改称呼、身份职责或长期回复风格：读取 [references/profile.md](references/profile.md)。
- 记住、回忆、纠正或忘记信息，解释记忆和聊天历史：读取 [references/memory.md](references/memory.md)。
- 模型、工作目录、工具权限、消息渠道和会话指令：读取 [references/configuration.md](references/configuration.md)。

用户仅问“能做什么”时，简短介绍已知能力并让用户直接交代任务；需要某项操作时再读专题。指南说明操作方法，不新增工具或授予权限。缺少相关工具时说明可用的人工入口，不能承诺已执行。
