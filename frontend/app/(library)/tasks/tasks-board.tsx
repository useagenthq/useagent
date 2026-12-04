"use client";

import { RiAddLine, RiDeleteBinLine } from "@remixicon/react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { InputBase, TextField } from "@/components/base/input/input";
import { Select, SelectItem } from "@/components/base/select/select";
import {
  createTask,
  deleteTask,
  fetchTasks,
  updateTask,
} from "./tasks-api";
import {
  ALL_PROJECTS,
  TASK_STATUSES,
  groupTasksByColumn,
  initialProjectFilter,
  projectOptions,
  type Task,
  type TaskStatus,
} from "./tasks-data";

const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  done: "Done",
  archived: "Archived",
};

type ChipColor = "neutral" | "blue" | "lime" | "gray";
const STATUS_CHIP: Record<TaskStatus, ChipColor> = {
  todo: "neutral",
  in_progress: "blue",
  done: "lime",
  archived: "gray",
};

export function TasksBoard({
  initial = [],
  initialRepos = [],
  initialError = false,
  initialProject,
}: {
  initial?: Task[];
  initialRepos?: string[];
  initialError?: boolean;
  /** The `?project=` deep-link, read server-side and used to preselect the
   *  filter so the SSR board already shows that project (no filter flash). */
  initialProject?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [tasks, setTasks] = useState<Task[]>(initial);
  const [repos] = useState<string[]>(initialRepos);
  const [project, setProject] = useState<string>(() => initialProjectFilter(initialProject));
  const [error, setError] = useState<"load" | "save" | null>(initialError ? "load" : null);
  const [loading, setLoading] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const scoped = project === ALL_PROJECTS ? undefined : project;

  // The project filter is mirrored into the URL so a board view is shareable and
  // back/forward correct. Selecting a project writes `?project=` (replace, no
  // history spam) while preserving any other query params; browser navigation
  // writes it back into state.
  const selectProject = useCallback(
    (next: string) => {
      setProject(next);
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next === ALL_PROJECTS) params.delete("project");
      else params.set("project", next);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const projectParam = searchParams?.get("project") ?? null;
  const firstParamSync = useRef(true);
  useEffect(() => {
    // Follow back/forward navigation. The first run matches the SSR seed, so
    // skip it - otherwise it would clobber `initialProject` on mount.
    if (firstParamSync.current) {
      firstParamSync.current = false;
      return;
    }
    setProject(initialProjectFilter(projectParam));
  }, [projectParam]);

  const refetch = useCallback(async (forProject?: string) => {
    setLoading(true);
    try {
      const fresh = await fetchTasks(forProject);
      setTasks(fresh);
      setError(null);
    } catch {
      setError("load");
    } finally {
      setLoading(false);
    }
  }, []);

  // Refetch when the project filter changes. The SSR seed already covers the
  // initial "all projects" view, so skip the first render for it.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (!mounted) {
      setMounted(true);
      return;
    }
    void refetch(scoped);
  }, [project]);

  const columns = useMemo(() => groupTasksByColumn(tasks), [tasks]);
  // Keep the active scope selectable even when it is deep-linked to a project
  // that has no tasks yet and is absent from the repo list - otherwise the
  // controlled select would render with no matching option.
  const options = useMemo(
    () => projectOptions(tasks, scoped ? [...repos, scoped] : repos),
    [tasks, repos, scoped],
  );

  const onCreate = useCallback(async () => {
    const title = newTitle.trim();
    if (!title) return;
    setBusyId("__create__");
    try {
      const created = await createTask({
        title,
        project_key: scoped ?? null,
      });
      setNewTitle("");
      // Only show it here when it belongs in the current filter.
      if (!scoped || created.project_key === scoped) {
        setTasks((prev) => [created, ...prev]);
      }
      setError(null);
    } catch {
      setError("save");
    } finally {
      setBusyId(null);
    }
  }, [newTitle, scoped]);

  const onMove = useCallback(async (task: Task, status: TaskStatus) => {
    if (status === task.status) return;
    setBusyId(task.id);
    try {
      const updated = await updateTask(task.id, { status });
      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)));
      setError(null);
    } catch {
      setError("save");
    } finally {
      setBusyId(null);
    }
  }, []);

  const onDelete = useCallback(async (id: string) => {
    setBusyId(id);
    try {
      await deleteTask(id);
      setTasks((prev) => prev.filter((t) => t.id !== id));
      setError(null);
    } catch {
      setError("save");
    } finally {
      setBusyId(null);
    }
  }, []);

  return (
    <div className="flex flex-col gap-5">
      {/* Controls: project filter + create affordance. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2 text-body-medium text-text-secondary">
          Project
          <Select
            aria-label="Filter by project"
            size="sm"
            className="w-56"
            selectedKey={project}
            onSelectionChange={(key) => {
              if (key !== null) selectProject(String(key));
            }}
          >
            <SelectItem id={ALL_PROJECTS}>All projects</SelectItem>
            {options.map((p) => (
              <SelectItem key={p} id={p}>
                {p}
              </SelectItem>
            ))}
          </Select>
        </div>

        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void onCreate();
          }}
        >
          <TextField
            aria-label="New task title"
            className="w-64"
            value={newTitle}
            onChange={setNewTitle}
          >
            <InputBase placeholder="Add a task..." autoComplete="off" />
          </TextField>
          <Button
            type="submit"
            size="small"
            leadingIcon={RiAddLine}
            disabled={busyId === "__create__" || !newTitle.trim()}
          >
            Add
          </Button>
        </form>
      </div>

      {error ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-body-regular text-text-error-primary">
            {error === "load"
              ? "Could not load the task board."
              : "Could not save the change."}
          </p>
          <Button
            size="small"
            variant="secondary"
            disabled={loading}
            onClick={() => void refetch(scoped)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {columns.map((col) => (
          <section
            key={col.status}
            className="flex flex-col gap-3 rounded-xl border border-border-button-default bg-background-secondary-default p-3"
          >
            <header className="flex items-center justify-between px-1">
              <h2 className="text-body-medium text-text-primary">{col.label}</h2>
              <Chip variant="caption" color={STATUS_CHIP[col.status]}>
                {col.tasks.length}
              </Chip>
            </header>

            <div className="flex flex-col gap-2">
              {col.tasks.length === 0 ? (
                <p className="px-1 py-6 text-center text-caption-1-regular text-text-tertiary">
                  {loading ? "Loading..." : "No tasks"}
                </p>
              ) : (
                col.tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    showProject={project === ALL_PROJECTS}
                    busy={busyId === task.id}
                    onMove={onMove}
                    onDelete={onDelete}
                  />
                ))
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function TaskCard({
  task,
  showProject,
  busy,
  onMove,
  onDelete,
}: {
  task: Task;
  showProject: boolean;
  busy: boolean;
  onMove: (task: Task, status: TaskStatus) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <article className="flex flex-col gap-2 rounded-lg border border-border-button-default bg-background-primary-default p-3 shadow-xs">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-body-medium text-text-primary">{task.title}</p>
        <Button
          size="xs"
          variant="ghost"
          iconOnly
          leadingIcon={RiDeleteBinLine}
          aria-label="Delete task"
          disabled={busy}
          onClick={() => onDelete(task.id)}
        />
      </div>

      {task.body ? (
        <p className="line-clamp-3 text-caption-1-regular text-text-secondary">{task.body}</p>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        {showProject && task.project_key ? (
          <Chip variant="caption" color="soft" className="max-w-[60%] truncate">
            {task.project_key}
          </Chip>
        ) : (
          <span />
        )}
        <Select
          aria-label="Task status"
          size="sm"
          className="w-32 shrink-0"
          selectedKey={task.status}
          isDisabled={busy}
          onSelectionChange={(key) => {
            if (key !== null && key !== task.status) onMove(task, key as TaskStatus);
          }}
        >
          {TASK_STATUSES.map((s) => (
            <SelectItem key={s} id={s}>
              {STATUS_LABEL[s]}
            </SelectItem>
          ))}
        </Select>
      </div>
    </article>
  );
}
