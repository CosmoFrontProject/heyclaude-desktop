/** What each tool call is called in the chat and in an exported conversation. */
export const TOOL_LABEL: Readonly<Record<string, string>> = {
  read_file: "读取", write_file: "写入", edit_file: "编辑", glob: "查找文件", grep: "搜索文件", bash: "执行命令",
  notebook_edit: "编辑笔记本", enter_worktree: "进入工作树", exit_worktree: "退出工作树", lsp: "代码查询",
  web_fetch: "抓取网页", web_search: "联网搜索",
  task_output: "查看任务输出", task_stop: "停止任务", monitor: "监视", schedule_wakeup: "预约唤醒",
  list_sessions: "查看其他对话", send_to_session: "给对话发消息", start_session: "启动新对话",
  schedule_task: "创建定时任务", list_scheduled_tasks: "查看定时任务", update_scheduled_task: "修改定时任务",
  delete_scheduled_task: "删除定时任务", notify_user: "发送通知",
  preview_open: "打开预览", preview_screenshot: "预览截图", preview_snapshot: "读取预览页面", preview_console: "预览控制台",
  preview_input: "操作预览", preview_eval: "在预览里执行脚本", preview_close: "关闭预览", window_screenshot: "窗口截图",
};
