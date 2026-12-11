import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api/client";
import { serverApi, useServerId } from "../../api/server-scope";
import { Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { copyText } from "../../ui/Controls";
import { useToast } from "../../ui/Toast";

/** Pretty JSON of `docker inspect` (secret env values masked server-side) with search. */
export function InspectPanel({ containerId }: { containerId: string }) {
  const sid = useServerId();
  const { data, isPending } = useQuery({
    queryKey: ["inspect", sid, containerId],
    queryFn: () => api<unknown>(`${serverApi(sid)}/containers/${containerId}/inspect`),
  });
  const [q, setQ] = useState("");
  const { toast } = useToast();
  const text = useMemo(() => (data ? JSON.stringify(data, null, 2) : ""), [data]);
  const lines = useMemo(() => text.split("\n"), [text]);
  const matches = q ? lines.reduce((n, l) => n + (l.toLowerCase().includes(q.toLowerCase()) ? 1 : 0), 0) : 0;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-line-soft px-5 py-3 text-[13px]">
        <div className="flex h-8 flex-1 items-center gap-2 border-[1.5px] border-line-soft px-2.5 focus-within:border-accent">
          <Icon name="search" size={14} className="text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search keys and values" aria-label="Search JSON" className="flex-1 bg-transparent outline-none" />
          {q && <span className="font-mono text-xs text-muted">{matches} lines</span>}
        </div>
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 hover:text-accent"
          onClick={async () => toast((await copyText(text)) ? "JSON copied" : "Copy failed")}
        >
          <Icon name="copy" size={14} /> Copy
        </button>
      </div>
      {isPending ? (
        <div className="p-5">
          <Skeleton className="h-64" />
        </div>
      ) : (
        <pre className="m-0 min-h-0 flex-1 overflow-auto bg-subtle p-4 font-mono text-[12px] leading-[1.55]">
          {lines.map((l, i) => {
            const hit = q && l.toLowerCase().includes(q.toLowerCase());
            if (q && !hit) return null;
            const m = /^(\s*)("(?:[^"\\]|\\.)*")(:\s?)(.*)$/.exec(l);
            return (
              <div key={i} className={hit ? "bg-accent-soft" : undefined}>
                <span className="mr-3 inline-block w-10 text-right text-muted select-none">{i + 1}</span>
                {m ? (
                  <>
                    {m[1]}
                    <span className="text-accent">{m[2]}</span>
                    {m[3]}
                    <span>{m[4]}</span>
                  </>
                ) : (
                  l
                )}
              </div>
            );
          })}
        </pre>
      )}
    </div>
  );
}
