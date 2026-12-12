import { useRef, useState } from "react";
import type { SessionSnapshot } from "../../../../shared/mobile-protocol";
import type { Controller } from "../state/controller";
import { Sheet } from "./Sheet";

export function TasksSheet({ s, controller, close, onError }: { s: SessionSnapshot; controller: Controller; close(): void; onError(e: unknown): void }) {
  const [output, setOutput] = useState<{ id: string; text: string }>();
  const request = useRef(0);
  return <Sheet title="后台任务" close={close}>
    {!s.aux.tasks.length && <p>暂无后台任务</p>}
    {s.aux.tasks.map(task => <section key={task.id} className="phone-task">
      <strong>{task.description || task.command}</strong><p>{{ running: "运行中", stopped: "已停止", exited: "已退出" }[task.status]}</p>
      <button onClick={async () => {
        const revision = ++request.current;
        try { const result = await controller.call("session.taskOutput", { key: s.key, taskId: task.id });
          if (request.current === revision) setOutput({ id: task.id, text: result.output });
        } catch (e) { onError(e); }
      }}>查看输出</button>
      {task.status === "running" && <button onClick={() => void controller.call("session.stopTask", { key: s.key, taskId: task.id }).catch(onError)}>停止任务</button>}
      {output?.id === task.id && <pre>{output.text || "暂无输出"}</pre>}
    </section>)}
  </Sheet>;
}
