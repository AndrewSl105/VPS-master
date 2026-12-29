# Panel: архітектура (чернетка на погодження, фаза 0)

Макети: Overview + проєкт / таб Containers — https://claude.ai/artifact/KNxPDzacKxjGmvdLjuEyEr
Схема БД: [apps/api/src/db/schema.ts](../apps/api/src/db/schema.ts)

## 1. Структура репозиторію

```
/                               ← репо (зараз = /root, див. примітку внизу)
├─ install.sh                   # Docker + compose, /var/lib/panel, ключі, домен/ACME, up -d; --update
├─ docker-compose.yml           # panel + caddy (label panel.managed=system)
├─ Dockerfile                   # multi-stage: build web+api → node:22-alpine (+ git, openssh-client, docker-cli, compose plugin)
├─ caddy/Caddyfile.base         # стартовий конфіг: admin API на внутрішній мережі, панель на PANEL_DOMAIN
├─ pnpm-workspace.yaml  package.json  tsconfig.base.json  eslint.config.js  .prettierrc
├─ CHANGELOG.md
├─ docs/ARCHITECTURE.md
├─ packages/
│  └─ shared/src/
│     ├─ schemas/               # zod: auth, project, env, deploy, container, cleanup, domain, metrics, settings
│     ├─ types.ts               # z.infer + DTO-типи відповідей API
│     ├─ dotenv.ts              # парсер/серіалізатор .env (спільний для Raw-редактора і бекенду)
│     ├─ env-diff.ts            # diff двох наборів змінних (added/changed/removed)
│     ├─ cron-human.ts          # "0 4 * * *" → "Every day at 04:00"
│     └─ validators.ts          # slug, branch, hostname, env key regex
└─ apps/
   ├─ api/src/
   │  ├─ server.ts              # Fastify, cookie, csrf, rate-limit, websocket, static SPA
   │  ├─ config.ts              # читає /var/lib/panel/.env.panel
   │  ├─ db/  schema.ts  client.ts  migrations/ (drizzle-kit)
   │  ├─ lib/
   │  │  ├─ crypto.ts           # AES-256-GCM encrypt/decrypt, mask
   │  │  ├─ exec.ts             # spawn з масивом аргументів + стрім + secret masker
   │  │  ├─ docker.ts           # dockerode singleton
   │  │  ├─ caddy.ts            # Caddy Admin API клієнт
   │  │  └─ audit.ts
   │  ├─ modules/               # кожен: routes.ts + service.ts
   │  │  ├─ auth/  projects/  deploy/ (queue.ts, pipeline.ts, steps/*)  webhooks/
   │  │  ├─ env/  env-groups/  containers/  images/  volumes/  networks/  system/
   │  │  ├─ metrics/ (collector-host.ts, collector-containers.ts, rollup.ts, alerts.ts)
   │  │  ├─ cleanup/ (planner.ts → dry-run, executor.ts, scheduler.ts)
   │  │  ├─ domains/  settings/  audit/
   │  └─ ws/                    # deployment-logs, container-logs, exec, metrics-live
   └─ web/src/
      ├─ styles/tokens.css      # усі кольори/відступи/шрифти як CSS-змінні
      ├─ ui/                    # дизайн-система (див. §3)
      ├─ layout/                # AppShell, Sidebar, Topbar, CommandPalette
      ├─ features/              # overview, projects, deploys, env, containers, images, volumes,
      │                         # networks, disk, server-metrics, cleanup, domains, settings, auth
      ├─ api/                   # fetch-клієнт (csrf), TanStack Query хуки, ws-хуки
      └─ main.tsx  router.tsx
```

Дані на сервері: `/var/lib/panel/{panel.db, .env.panel, projects/<slug>/{repo,logs,ssh}}`.

## 2. Схема БД — коротко

| Таблиця | Призначення |
|---|---|
| `users`, `sessions` | один власник; argon2id; сесії зберігаються як sha256 токена; CSRF-токен на сесію; TOTP опційно |
| `projects` | як у ТЗ + `health_timeout_sec`, `cancel_queued_on_new_trigger` |
| `deployments` | статус, `failed_step`, `image_tags` (service → tag), `env_version_id` (для rollback), лог у файлі |
| `env_vars` | належить **або** проєкту, **або** групі (CHECK); усі значення зашифровані, `is_secret` лише керує маскуванням |
| `project_env_files` | інші env-файли проєкту (з `env_file:`), якими керує панель: шлях у репозиторії + sha256 вмісту, який панель востаннє прочитала або записала. Інший вміст на сервері зупиняє деплой. `env_vars.file` і `env_versions.file` вказують на цей шлях; `""` — основний `.env` |
| `env_groups`, `project_env_groups` | групи + порядок злиття |
| `env_versions` | повний зашифрований снапшот на кожне збереження + незашифрований список змінених ключів |
| `domains` | сервіс/порт/хост + статус сертифіката |
| `cleanup_policies` | `project_id IS NULL` = глобальна; проєктна перекриває лише не-null поля. Томів тут немає навмисно |
| `cleanup_runs` | історія та dry-run результати |
| `host_metrics`, `container_metrics` | одна таблиця на тип, колонка `resolution` (raw/1m/15m), PK (resolution, …, ts) |
| `alerts` | відкриті/закриті попередження disk/RAM |
| `settings` | key-value, секрети в `value_enc` |
| `audit_log` | дія, ціль, meta (без секретів) |

Рішення, які варто підтвердити:
- Лог деплою пишемо у файл (а не в SQLite), щоб БД не росла; у БД лише шлях.
- Усі env-значення шифруються, не лише секретні — простіше і безпечніше.
- Метрики: дві широкі таблиці замість EAV — швидше для графіків і менше місця.

## 3. Дизайн-система (`apps/web/src/ui`)

**Основи:** `tokens.css` (кольори, лінії 1.5/1 px, тінь `4px 4px 0`, шрифти, 8px-сітка, 120 ms), `Icon` (лінійні SVG, stroke 1.5).

**Примітиви:**
- `Button` — variant: primary (чорна → фіолетова на hover) / secondary (біла з рамкою) / ghost / danger; size sm/md; `loading`
- `SplitButton` — основна дія + меню (Deploy)
- `IconButton` — обовʼязковий `aria-label`
- `Input`, `Textarea`, `Select` (Radix), `Checkbox`, `Switch`, `Field` (label + hint + error)
- `Badge` — tone: live / building / failed / stopped / neutral / accent; завжди іконка + текст
- `StatusBadge` — мапить статус деплою/контейнера на Badge
- `Kbd`, `Mono` (tabular-nums), `CopyField` (значення + Copy), `SecretValue` (•••••• + око → reveal)
- `Tooltip`, `DropdownMenu`, `Popover` (Radix)

**Композитні:**
- `Card` (hover = тверда тінь), `CreateCard` (пунктир + `+`)
- `KpiTile` (лейбл, значення, підпис, спарклайн), `Sparkline`, `TimeSeriesChart` (uPlot), `RangeTabs` (1h/24h/7d/30d)
- `DataTable` — щільний (44 px), сортування, вибір чекбоксами, `BulkActionBar`, на < 900 px рендерить картки
- `Tabs` (підкреслення 2 px), `Breadcrumbs`, `SectionHeader` (H2 + повноширинний розділювач)
- `Modal` / `ConfirmDialog` (червона кнопка, опційне «введіть назву»)
- `Drawer` (бічна панель для логів/inspect), `Toast` (чорні, внизу праворуч)
- `LogViewer` (xterm.js: follow, пошук, tail 100/500/2000, download), `Terminal` (xterm.js + exec WS), `JsonViewer` (inspect із пошуком)
- `EnvTable`, `EnvRawEditor`, `EnvDiff`, `StickyChangesBar`
- `CronInput` (з людським прев'ю), `EmptyState` (SVG + речення + кнопка), `Skeleton` (тонка рамка)

**Лейаут:** `AppShell`, `Sidebar` (280 / згорнутий до іконок / drawer < 900 px), `Topbar`, `CommandPalette` (⌘K), `AlertBadge`, `UserMenu`.

## Примітки

- **Контраст:** `#A3A3A3` на білому ≈ 2.5:1, що не проходить WCAG AA для тексту. Пропоную використовувати його лише для disabled і декоративних елементів, а сірі mono-лейбли робити `#6B6B6B` (так і зроблено в макеті).
- **Репо в `/root`:** git ініціалізовано в домашній теці root, тому `.gitignore` за замовчуванням блокує всі dot-файли верхнього рівня (`.ssh`, `.claude*`, `.config` тощо). Акуратніше винести проєкт у `/root/panel` або `/opt/panel-src`.
