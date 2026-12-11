# Завдання: мультисерверна панель (SSH + агент)

> Промпт для coding-агента. Поклади цей файл у `docs/MULTI_SERVER_PROMPT.md` і дай агенту команду:
> «Прочитай docs/MULTI_SERVER_PROMPT.md і docs/ARCHITECTURE.md, потім виконуй по фазах».

---

## 0. Контекст

Ти працюєш у репозиторії `panel` (версія 0.10.0). Це self-hosted деплой-панель на один VPS, легка заміна Coolify + Portainer.

- **Стек:** pnpm monorepo. `apps/api`: Fastify, Drizzle ORM, SQLite (better-sqlite3), dockerode, tsup, vitest. `apps/web`: React, Vite, TanStack Query, React Router, власна дизайн-система в `apps/web/src/ui`. `packages/shared`: zod-схеми, типи, парсери.
- **Розгортання:** `install.sh` піднімає `docker-compose.yml` (контейнери `panel` + `panel-caddy`). Дані лежать у `/var/lib/panel` (`panel.db`, `.env.panel` з `PANEL_MASTER_KEY`, `projects/<slug>/{repo,logs}`).
- **Перед початком прочитай:** `README.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`, `apps/api/src/db/schema.ts`, `apps/api/src/lib/{docker,exec,paths,crypto}.ts`, `apps/api/src/modules/deploy/{pipeline,compose,queue}.ts`, `apps/api/src/modules/domains/{caddy,dns,monitor,certs,service}.ts`, `apps/api/src/modules/host/sampler.ts`, `apps/api/src/modules/docker/*`, `apps/api/src/modules/cleanup/service.ts`, `apps/api/src/modules/mcp/tools.ts`, `apps/web/src/main.tsx`, `apps/web/src/layout/*`.

**Проблема.** Уся панель неявно вважає, що Docker, файли проєктів, Caddy і `/proc` знаходяться на тій самій машині, що й панель:
- `lib/docker.ts` — dockerode-синглтон на `/var/run/docker.sock`, його імпортують ~15 модулів;
- `deploy/compose.ts` і `cleanup/service.ts` локально запускають `spawn("docker", …)`;
- `git/git.ts` і `lib/paths.ts` тримають репозиторій у `/var/lib/panel/projects/<slug>/repo`, і compose запускається прямо там;
- `domains/caddy.ts` працює через Caddy admin API по unix-сокету в спільному volume;
- `host/sampler.ts`, `docker/exposure.ts`, `domains/dns.ts`, `overview/routes.ts` читають `/host/proc` і `/host/root`;
- `docker/host-terminal.ts` запускає privileged-контейнер із `nsenter -t 1`;
- у БД ніде немає поняття «сервер».

---

## 1. Мета

Панель керує **багатьма серверами (нодами)**. Сама панель може працювати на окремому маленькому VPS, а проєкти деплояться на будь-яку з підключених нод.

**Головна UX-вимога: додати сервер має бути максимально просто.** Користувач вводить IP і пароль root і натискає «Додати». Далі все робиться автоматично, і за 1–3 хвилини сервер готовий до деплою.

Для зв'язку з нодою є **два взаємозамінні транспорти**, які обираються для кожного сервера окремо, і їх можна перемикати:

| Транспорт | Як працює | Коли обирати |
|---|---|---|
| `ssh` | Панель сама підключається до ноди по SSH (ключ, згенерований під час онбордингу). На ноді лише Docker і Caddy. | Просто, нічого зайвого на сервері. Нода має бути доступна з панелі по SSH. |
| `agent` | На ноді працює контейнер `panel-agent`, який сам відкриває вихідне WSS-з'єднання до панелі. | Нода за NAT або з закритим SSH; швидші метрики й логи (push); стійкість до розривів. |

Третій транспорт, `local`, — це поточна поведінка (сокет і файли на тій самій машині). Сервер, на якому зараз стоїть панель, стає нодою `local`, і **всі наявні проєкти продовжують працювати без змін**.

**Не входить у задачу:** кілька користувачів і ролі, Kubernetes/Swarm, балансування одного проєкту між кількома нодами, Windows-ноди.

---

## 2. Обов'язкові інваріанти і пастки

1. **Bind mounts і build context резолвить демон Docker на своєму хості.** Варіант «`DOCKER_HOST=ssh://…` і запускати compose з панелі» **заборонений**: він зламає `./data:/data` та подібні шляхи. Файли проєкту мають фізично лежати на ноді, і `docker compose` запускається **на ноді**.
2. **Дані проєкту не можна губити між деплоями.** Каталог проєкту на ноді стабільний: `/var/lib/panel-node/projects/<slug>/repo`. Невідстежувані git-ом файли (`./data`, `./uploads` тощо) переживають деплой, як зараз при `git checkout`.
3. **Пароль від сервера ніколи не зберігається:** ні в БД, ні в логах, ні в audit, ні в `deployments`. Він живе лише в пам'яті на час онбордингу. Маскуй його через наявний secret masker у `exec.ts` і `DeployLog`.
4. **Host key pinning (TOFU).** Під час онбордингу показуємо SHA256-відбиток host key ноди, користувач його підтверджує, і ми його зберігаємо. Якщо пізніше ключ не збігається, з'єднання **не встановлюється**. Нода отримує статус `host_key_mismatch` із зрозумілим поясненням («сервер перевстановили? або MITM») і кнопкою «Прийняти новий ключ», яка вимагає sudo-mode.
5. **Compose ніколи не бачить env панелі.** Це правило вже діє (`cleanEnv`), і на ноді воно теж мусить виконуватися: віддалена команда запускається з чистим оточенням (`env -i PATH=… HOME=… LANG=C.UTF-8 …`).
6. **Аргументи лише масивом.** Для SSH-exec, де потрібен рядок, обов'язково екрануй кожен аргумент (одна функція `shellQuote` у `lib/`, покрита тестами). Ніякої інтерполяції користувацьких рядків без екранування.
7. **Секрети нод** (приватний SSH-ключ, облікові дані агента) шифруються через `lib/crypto.ts` (`*_enc`, ключ `PANEL_MASTER_KEY`). Бекап `panel.db` разом із `.env.panel` і далі є достатнім для відновлення.
8. **Нічого не ламати.** Після фази 1 поведінка для ноди `local` ідентична поточній: ті ж шляхи, той самий Caddy, ті ж тести. Наявні снапшоти Caddy і тести мають проходити.
9. **Падіння панелі або зв'язку не зупиняє проєкти.** Нода без панелі працює далі: контейнери з `restart: unless-stopped`, Caddy з `--resume`.
10. **Усі дії над нодами пишуться в audit:** `server.add`, `server.remove`, `server.rekey`, `server.accept_host_key`, `server.transport_change`, `server.join_token.create`. Секретів у `meta` немає.

---

## 3. Архітектура: абстракція ноди

### 3.1 Інтерфейс `NodeTransport`

Створи `apps/api/src/nodes/` (окремо від `modules/`, бо це інфраструктурний шар):

```ts
// apps/api/src/nodes/types.ts
export interface NodeExecOptions {
  cwd?: string;
  env?: Record<string, string>;      // завжди clean env на ноді
  onLine?: (line: string, stream: "out" | "err") => void;
  signal?: AbortSignal;              // abort мусить реально вбити процес на ноді
  timeoutMs?: number;
  keepBytes?: number;
  input?: string | NodeJS.ReadableStream;
}

export interface NodeTransport {
  readonly serverId: string;
  readonly kind: "local" | "ssh" | "agent";

  /** Запуск бінарника з масивом аргументів. Та сама семантика, що run() у lib/exec.ts. */
  exec(cmd: string, args: string[], opts?: NodeExecOptions): Promise<RunResult>;

  /** Файли на ноді (лише в дозволених коренях, див. 3.4). */
  fs: {
    readFile(path: string): Promise<Buffer>;
    writeFile(path: string, data: string | Buffer, mode?: number): Promise<void>; // атомарно: tmp + rename
    exists(path: string): Promise<boolean>;
    mkdirp(path: string, mode?: number): Promise<void>;
    rm(path: string, opts?: { recursive?: boolean }): Promise<void>;
    /** Розпакувати tar-потік у dir. */
    extractTar(dir: string, tar: NodeJS.ReadableStream): Promise<void>;
  };

  /**
   * Двонаправлений потік до unix-сокета на ноді: "docker" → /var/run/docker.sock,
   * "caddy-admin" → сокет admin API Caddy ноди.
   */
  openSocket(target: "docker" | "caddy-admin"): Promise<NodeJS.ReadWriteStream>;

  /** Інтерактивний shell з PTY на хості ноди (для Terminal). */
  openPty(opts: { cols: number; rows: number }): Promise<PtySession>;

  /** Сирі дані для метрик хоста (вміст /proc/* і statfs), парсинг спільний. */
  readHostStats(): Promise<RawHostStats>;

  ping(): Promise<{ ok: boolean; latencyMs: number }>;
  close(): Promise<void>;
}
```

### 3.2 Реалізації

- **`LocalTransport`**: `exec` проксіює в наявний `run()`; `fs` працює через `node:fs`; `openSocket` відкриває `net.connect` до локальних сокетів; `openPty` використовує поточний механізм `host-terminal.ts` (nsenter-контейнер); `readHostStats` читає `/host/proc` і `/host/root`, як зараз.
- **`SshTransport`** (бібліотека `ssh2`):
  - одне постійне з'єднання на ноду з keepalive (15 с), автоперепідключенням (експоненційний backoff до 60 с) і перевіркою host key через `hostVerifier` проти збереженого відбитка;
  - `exec` → `conn.exec()` з clean env. **Скасування:** віддалена команда обгортається так, щоб отримати її PGID (`sh -c 'echo "__PGID:$$"; exec setsid …'` або аналог). На abort виконується `kill -TERM -<pgid>`, через 5 с `-KILL`. Просте закриття каналу процес на ноді не вбиває, і на це потрібен тест;
  - `fs` → SFTP; `extractTar` → `exec("tar", ["-x", "-C", dir], { input: stream })`;
  - `openSocket` → `conn.openssh_forwardOutStreamLocal(socketPath)`;
  - `openPty` → `conn.shell({ term: "xterm-256color", cols, rows })`;
  - `readHostStats` → один `exec` раз на інтервал: `cat /proc/stat /proc/meminfo /proc/loadavg /proc/net/dev` + `df -B1 --output=… / /var/lib/docker` з роздільниками-маркерами;
  - якщо користувач не root: команди, що цього потребують, виконуються через `sudo -n`. Під час онбордингу перевір, що `sudo -n true` працює, або що користувач є в групі `docker` (і чесно попередь, що група docker фактично дорівнює root).
- **`AgentTransport`**: обгортка над WSS-сесією агента (протокол у розділі 5). Ті самі методи реалізуються як RPC і мультиплексовані потоки.

### 3.3 Реєстр нод і Docker на ноді

```ts
// apps/api/src/nodes/registry.ts
nodes.get(serverId): NodeTransport          // ліниве створення, кеш, перепідключення
nodes.docker(serverId): Docker              // dockerode для цієї ноди
nodes.forProject(projectId | slug): NodeTransport
nodes.status(serverId): "online" | "offline" | "connecting" | "host_key_mismatch" | "error"
nodes.onStatusChange(fn)
```

**dockerode для віддалених нод.** Для кожної ноди панель піднімає локальний unix-сокет-проксі `/run/panel/nodes/<serverId>/docker.sock` (`net.createServer`). Кожне вхідне з'єднання з'єднується з `transport.openSocket("docker")`, а dockerode створюється з `socketPath` цього проксі. Так стріми (logs, attach, exec, stats, events) працюють для **обох** транспортів однаково, без спеціальних випадків. Для `local` використовується сам `/var/run/docker.sock`.

Те саме для Caddy: `/run/panel/nodes/<serverId>/caddy-admin.sock` → `openSocket("caddy-admin")`. Функцію `admin()` у `domains/caddy.ts` параметризуй сокетом ноди.

**Рефакторинг імпортів.** `lib/docker.ts` перестає експортувати синглтон `docker`. Усі модулі отримують Docker через `nodes.docker(serverId)`. Хелпери (`listAllContainers`, `containersOfProject`, `imageExists`, `containerLogTail`, кеш) приймають `serverId`, і кеш тепер ведеться окремо для кожної ноди. Знайди всі імпорти через `grep -rn "lib/docker"` і переведи кожен.

### 3.4 Шляхи на ноді

- Корінь даних ноди: `NODE_DATA_DIR = /var/lib/panel-node` (для `local` лишається `/var/lib/panel`, щоб не мігрувати наявні проєкти).
- `projectPaths(slug)` → `projectPaths(server, slug)`: `{ base, repo, override, envFile }` на ноді.
- **Логи деплоїв лишаються на панелі** (`/var/lib/panel/projects/<slug>/logs`), бо їх пише панель.
- **Git-кеш лишається на панелі** (`/var/lib/panel/git/<slug>`): deploy-ключі й GitHub-токен ніколи не потрапляють на ноди.
- `fs`-операції транспорту дозволені лише всередині `NODE_DATA_DIR` (і `/etc/panel-node` для агента). Будь-який інший шлях повертає помилку. Перевірку `insideRepo` залиш.

---

## 4. Онбординг через SSH («IP + пароль»)

### 4.1 Майстер у UI

`Servers → Add server`, вкладка **«IP і пароль (SSH)»**:

- поля: назва (за замовчуванням hostname ноди), IP або hostname, порт (22), користувач (`root`), **пароль** або **приватний ключ** (textarea + passphrase);
- перемикач «Після налаштування: підключатися через SSH / встановити агента»;
- натиск «Підключити» запускає фоновий job онбордингу з **живим логом кроків** (той самий стиль, що `DeployLogView`) через WS `/ws/servers/:id/onboarding`.

### 4.2 Кроки онбордингу (бекенд, `modules/servers/onboarding.ts`)

Кожен крок: назва, статус, тривалість, зрозуміла помилка з порадою.

1. **connect**: підключення паролем або ключем. Отримуємо host key, рахуємо `SHA256:…`. Майстер **зупиняється** і показує відбиток: «Підтвердіть, що це ваш сервер». Підказка: команда, якою це можна звірити через консоль провайдера (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). Типові помилки перекладаються людською мовою: auth failed, timeout, connection refused, `PermitRootLogin no`.
2. **inspect**: `uname -m`, `/etc/os-release`, RAM, диск, наявність `docker`, `docker compose`, `curl`, перевірка sudo. Підтримка: Ubuntu 22.04/24.04, Debian 12. Інші ОС: зрозуміла відмова (або «спробувати все одно» через чекбокс).
3. **ports**: чи вільні 80 і 443 (`ss -ltnH`). Якщо зайняті, показуємо, ким саме (`ss -ltnp`), і просимо звільнити. Не продовжуємо без явного «Продовжити без доменів».
4. **key**: генеруємо ed25519-ключ (перевикористай `generateDeployKey` або аналог), ідемпотентно додаємо публічний ключ у `~/.ssh/authorized_keys` з коментарем `panel@<panel-domain>:<serverId>`, перепідключаємося **ключем** і перевіряємо. Лише після цього пароль витирається з пам'яті.
5. **docker**: якщо Docker немає, встановлюємо (логіку `install_docker` з `install.sh` винеси в спільний скрипт `scripts/node-bootstrap.sh`, який заливається на ноду й виконується). Логи йдуть у майстер.
6. **dirs**: створюємо `/var/lib/panel-node/{projects,stack}` (mode 700).
7. **stack**: заливаємо `/var/lib/panel-node/stack/docker-compose.yml` і Caddyfile ноди та запускаємо `docker compose -p panel-node up -d`. Стек ноди містить:
   - `panel-node-caddy` (`caddy:2.10-alpine`, `--resume`, admin на unix-сокеті у volume `caddy_admin`, порти 80/443/443udp, мережа `panel_proxy`, лейбл `panel.managed=system`);
   - для транспорту `agent` ще й `panel-agent` (див. розділ 5).
8. **ips**: публічні IPv4/IPv6 ноди. Функції `hostPublicIpv4/6` з `dns.ts` перероби на парсинг тексту, який приходить з ноди; також звіряємо з IP, введеним користувачем. Зберігаємо в `servers.public_ipv4/ipv6`, поле можна редагувати в налаштуваннях сервера.
9. **verify**: `docker info`, `docker compose version`, ping Caddy admin через `openSocket`, тестовий контейнер `hello-world` (з видаленням).
10. **ready**: статус `online`, редірект на сторінку сервера.

Онбординг **ідемпотентний**: повторний запуск на той самий сервер нічого не ламає. Якщо онбординг впав, сервер лишається в статусі `error` з кнопкою «Повторити з кроку N».

### 4.3 Інші дії із сервером

- **Rotate key:** новий ключ → додати → перевірити → прибрати старий з `authorized_keys`.
- **Accept new host key:** sudo-mode, показати старий і новий відбиток.
- **Switch transport** ssh ↔ agent: встановлення або видалення агента через наявний канал, зміна `servers.transport`, перевірка.
- **Remove server**, діалог з опціями:
  - «лише відв'язати (усе на сервері працює далі)»;
  - «зупинити й видалити проєкти панелі та стек ноди». Тут вводити назву сервера для підтвердження, а volumes видаляти лише окремим чекбоксом.
  - Проєкти цього сервера не можна залишити «висіти»: їх треба видалити або перенести (фаза 6).

---

## 5. Транспорт «агент»

### 5.1 Пакет `apps/agent`

- Node 22, TypeScript, той самий pnpm-workspace. Імпортує лише `packages/shared` (протокол і парсери).
- Docker-образ `panel-agent:<version>` (multi-arch amd64/arm64), який збирає CI або `install.sh` панелі. Панель роздає образ або вказує його в реєстрі (наприклад, GHCR). Версії агента й панелі сумісні в межах `PROTOCOL_VERSION`.
- Запускається в стеку ноди:
  - volumes: `/var/run/docker.sock`, `/var/lib/panel-node`, `/proc:/host/proc:ro`, `/:/host/root:ro`, `caddy_admin`, `/etc/panel-node` (облікові дані агента, mode 600);
  - `pid: host` і `privileged` **не** вмикати за замовчуванням. Хост-shell агент робить так само, як зараз панель: через короткоживучий nsenter-контейнер, який він запускає через Docker API.
- **Агент не слухає жодного порту.** Лише вихідне з'єднання до `wss://<panel-domain>/agent/connect`.

### 5.2 Підключення і автентифікація

1. У панелі `Servers → Add server → «Команда для агента»` генерує **join-токен**: одноразовий, TTL 1 год, у БД зберігається лише sha256 (як `apiTokens`). Показуємо готову команду:
   ```bash
   curl -fsSL https://<panel-domain>/node/install.sh | sudo bash -s -- --join <token>
   ```
   `install.sh` ноди (роздає панель) робить ті самі кроки, що й SSH-онбординг (inspect, ports, docker, dirs, stack), тільки локально, і запускає агента.
2. Під час першого старту агент генерує ed25519-ключову пару (приватний ключ лишається в `/etc/panel-node/agent.key`) і робить `POST /agent/enroll` з `{ joinToken, publicKey, hostname, os, arch, versions }`. Панель гасить токен, створює або оновлює `servers`, зберігає `agent_public_key`.
3. Кожне з'єднання проходить challenge-response: панель надсилає nonce, агент підписує його своїм ключем. Сесія без підпису за 10 с закривається. Агент перевіряє TLS панелі (системні CA; опційно pin відбитка, отриманий під час enroll).
4. **Шлях «IP + пароль → агент»:** SSH-онбординг (розділ 4) сам створює join-токен, запускає на ноді `install.sh --join` і чекає enroll. Після цього SSH-ключ можна залишити як резервний канал (опція «залишити SSH-доступ панелі як fallback»).

### 5.3 Протокол (`packages/shared/src/agent-protocol.ts`)

Один WebSocket, мультиплексування каналів:

- **Керуючі повідомлення (JSON):** `hello` (версії, capabilities), `ping`/`pong` (кожні 15 с; 3 пропущені → offline), `rpc.req`/`rpc.res` (`id`, `method`, `params`, `error`), `event` (метрики, docker events, статус).
- **Бінарні фрейми потоків:** `[u32 channelId][u8 type: open|data|end|error|resize|signal][payload]`. Back-pressure: credit-based вікно (наприклад, 1 МБ на канал), щоб великий `docker build` лог чи tar не забивав сокет.
- **RPC-методи:** `exec.start` (повертає channelId; stdin/stdout/stderr — канали; `signal` для TERM/KILL), `fs.read`, `fs.write`, `fs.exists`, `fs.mkdirp`, `fs.rm`, `fs.extractTar` (канал), `socket.open` (`docker` | `caddy-admin` → сирий двонаправлений канал), `pty.open`, `host.stats`, `agent.update`, `agent.info`.
- **Push:** агент сам шле `event: host.sample` кожні 5 с і `event: docker.event` (стрім `docker events`). Панель на цьому транспорті не опитує ноду.
- **Allowlist у агента:** `exec` дозволений лише для `docker`, `tar`, `sh` (тільки для фіксованих скриптів у `/var/lib/panel-node/stack`), `cat`, `df`, `ss`, `ip`, `ufw`. fs обмежена коренями з 3.4. Це захист на випадок компрометації сесії, хоча панель і так має root-рівень через docker.sock.

### 5.4 Життєвий цикл

- Перепідключення агента: backoff 1 → 2 → 5 → 10 → 30 → 60 с, з jitter.
- Під час розриву Docker-операції, які чекають ноду, отримують помилку «Сервер offline», а запущений деплой падає з `failedStep` поточного кроку і повідомленням «втрачено з'єднання з сервером». Метрики за час розриву втрачаються; агент може тримати буфер на 10 хв і досилати його.
- **Self-update:** панель шле `agent.update { image }`. Агент запускає одноразовий контейнер-«updater», який робить `docker compose pull && up -d` для `panel-agent` і завершується. У UI показуємо версію агента і бейдж «доступне оновлення».

---

## 6. Модель даних (міграція `0005_servers.sql`)

```ts
export const servers = sqliteTable("servers", {
  id: id(),
  name: text("name").notNull().unique(),
  transport: text("transport", { enum: ["local", "ssh", "agent"] }).notNull(),
  status: text("status", { enum: ["onboarding", "online", "offline", "error", "host_key_mismatch"] }).notNull().default("onboarding"),
  statusMessage: text("status_message"),
  // ssh
  host: text("host"), port: integer("port").default(22), username: text("username"),
  sshPrivateKeyEnc: text("ssh_private_key_enc"), sshPublicKey: text("ssh_public_key"),
  hostKeyFingerprint: text("host_key_fingerprint"), // SHA256:...
  useSudo: integer("use_sudo", { mode: "boolean" }).notNull().default(false),
  // agent
  agentPublicKey: text("agent_public_key"), agentVersion: text("agent_version"),
  // facts
  publicIpv4: text("public_ipv4"), publicIpv6: text("public_ipv6"),
  os: text("os"), arch: text("arch"), dockerVersion: text("docker_version"),
  cpuCount: integer("cpu_count"), memTotal: integer("mem_total"),
  dataDir: text("data_dir").notNull(), // /var/lib/panel для local, /var/lib/panel-node для решти
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(), updatedAt: updatedAt(),
});

export const serverJoinTokens = sqliteTable("server_join_tokens", {
  id: id(), tokenHash: text("token_hash").notNull().unique(),
  serverId: text("server_id"), // заповнюється після enroll
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }), createdAt: createdAt(),
});
```

Зміни в наявних таблицях:

- `projects.server_id` (NOT NULL, FK → servers, `onDelete: restrict`). Міграція створює сервер `local` (id `local`, transport `local`, `data_dir=/var/lib/panel`) і проставляє його всім проєктам. `slug` лишається глобально унікальним (простіше для MCP, логів і alias'ів).
- `host_metrics`: додати `server_id`, PK `(server_id, resolution, ts)`. Перестворення таблиці з копіюванням даних із `server_id='local'`.
- `container_metrics`: додати `server_id`, PK `(resolution, server_id, container_id, ts)`, оновити індекс.
- `alerts`: додати `server_id` (nullable для доменних), новий `kind`: `server_offline`.
- `cleanup_policies`: додати `server_id` (nullable). Ієрархія: глобальна → серверна → проєктна.
- `cleanup_runs`: додати `server_id`.
- `domains`: без змін (сервер визначається через проєкт), `hostname` лишається глобально унікальним.
- `settings`: ключ `local_node_enabled` (див. розділ 10).

Сервер `local` створюється, лише якщо панель має доступ до `/var/run/docker.sock`. Інакше (панель стоїть «голою» на окремому VPS) проєкти без `server_id` неможливі, і UI одразу веде в майстер «Додати сервер».

---

## 7. Зміни по модулях

### 7.1 Деплой (`modules/deploy/*`, `modules/git/git.ts`)

- `queue.ts`: «одна активна деплой-операція на проєкт» лишається. Додай ліміт паралельних **збірок на ноду** (setting, за замовчуванням 2), щоб не вбити маленький VPS.
- `pipeline.ts`, кроки:
  1. **fetch**: на панелі, як зараз, у git-кеші (`/var/lib/panel/git/<slug>`), без робочої копії (`--bare` або worktree для `readFileAt`).
  2. **sync** (новий крок `DeployStep`): `git archive --format=tar <sha> [rootDir]` → `transport.fs.extractTar(repoDir)` на ноді. Синхронізація без втрати даних:
     - на ноді лежить `.panel-manifest` зі списком файлів, розпакованих минулого разу;
     - файли, які були в старому маніфесті й відсутні в новому, видаляються;
     - **усі інші файли (невідстежувані, дані) не чіпаємо**;
     - новий маніфест записується атомарно;
     - для `local` залиш поточну логіку `checkout` (без змін поведінки);
     - **submodules і Git LFS:** у v1 перевір `.gitmodules` і `.gitattributes` (`filter=lfs`). Якщо вони є, деплой падає з поясненням (або реалізуй підтримку submodules: `git archive` для кожного submodule і злиття tar). Обрані рішення опиши в CHANGELOG.
  3. **env**: `.env` пишеться через `transport.fs.writeFile(..., 0o600)`.
  4. **build/pull/tag/up**: `compose()` викликає `transport.exec("docker", [...composeArgs])` з clean env. `composeArgs` будує шляхи **ноди**. `docker tag` іде через `nodes.docker(serverId)`.
  5. **healthcheck**: через Docker ноди.
- **Скасування** (`signal`) реально вбиває `docker compose build` на ноді. Потрібен тест на `SshTransport` (див. 3.2).
- `writeOverride`/`removeOverride` працюють через `transport.fs`.
- Лог деплою пишеться на панелі. Додай на початку рядок `Server: <name> (<transport>)`.
- Rollback не змінюється: снапшот-образи вже лежать на ноді.

### 7.2 Домени і Caddy (`modules/domains/*`)

- `buildCaddyConfig(serverId)`: тільки домени проєктів цієї ноди. Домен панелі (`panel_domain`) потрапляє лише в конфіг ноди, де живе сама панель (`local`, якщо панель на ній).
- `syncCaddy(serverId)`, `startCaddySync`: окремо для кожної ноди; при переході ноди в `online` виконується sync.
- `attachServiceToProxy(serverId, …)`: мережа `panel_proxy` на ноді.
- `certStatus`: TLS-з'єднання до **IP ноди** з SNI hostname (не до локального Caddy).
- `certs.ts` (`caddyCertErrors`): читати логи контейнера Caddy **цієї ноди** через її Docker.
- `dns.ts`: `checkDns(hostname, expected)`, де `expected` дорівнює `servers.public_ipv4/ipv6` ноди проєкту. Повідомлення «вказує на інший сервер» уточнюється: «вказує на сервер X», якщо IP належить іншій ноді панелі.
- `monitor.ts`: `probeDomain` dial'ить IP ноди проєкту.
- Тести: снапшоти Caddy для двох нод з різними доменами; домен панелі присутній лише на своїй ноді.

### 7.3 Docker-сторінки (`modules/docker/*`)

- Усі роути отримують `serverId`: `/api/servers/:serverId/containers`, `/images`, `/volumes`, `/networks`, `/disk`. Старі роути (`/api/containers` тощо) лишаються як аліаси для `local` протягом однієї мінорної версії; позначити deprecated у CHANGELOG.
- WS (`ws.ts`, `project-logs.ts`): `serverId` у шляху або визначається з проєкту.
- `stats.ts` (`ContainerStatsCollector`): окремий колектор на ноду. Для `agent` можна через push.
- `exposure.ts`: `ufwStatus` і читання файлів хоста через `transport.fs`/`exec`.
- `host-terminal.ts`: `openPty` транспорту. Для `local` і `agent` це nsenter-контейнер на ноді. Образ для `agent` бери `panel-agent` (у ньому є `nsenter`), для `local` той самий, що зараз. Для `ssh` це звичайний SSH shell. Sudo-mode і ліміти сесій лишаються.

### 7.4 Метрики (`modules/host/sampler.ts`, `modules/metrics/*`)

- Винеси парсери `/proc/stat`, `/proc/meminfo`, `/proc/net/dev`, `/proc/loadavg`, statfs у `packages/shared/src/host-stats.ts` як **чисті функції над рядками** (використовують і панель, і агент). Тести на реальних прикладах `/proc`.
- `HostSampler` створюється окремо для кожної ноди: `local` читає файли, `ssh` опитує раз на 10 с, `agent` приймає push (5 с).
- `store.ts`: усі insert/rollup/alerts з `server_id`. Алерти disk/RAM рахуються для кожної ноди. Новий алерт `server_offline` (нода offline > 2 хв).
- `overview/routes.ts`: зведення по всіх нодах + деталі кожної.

### 7.5 Cleanup (`modules/cleanup/*`)

- `planCleanup`/`runCleanup(serverId, …)`, планувальник обходить ноди по черзі (не паралельно).
- Політики: глобальна → серверна → проєктна.
- `pruneBuildCache`: `transport.exec("docker", ["builder", "prune", …])`.

### 7.6 Проєкти, env, webhooks

- Створення проєкту: обов'язкове поле `serverId` (за замовчуванням єдина online-нода або `local`).
- `projects/service.ts` і роути: статус контейнерів через Docker ноди проєкту. Якщо нода offline, статус проєкту `unknown` з причиною.
- Webhooks не змінюються (приходять на панель), деплой іде на ноду проєкту.
- Env не змінюється (зберігається на панелі, пишеться на ноду під час деплою).

### 7.7 MCP (`modules/mcp/tools.ts`)

- **Нові read-інструменти:** `list_servers` (id, name, transport, status, IP, CPU/RAM/disk зараз, кількість проєктів, версія агента), `get_server` (деталі + відкриті алерти).
- **Змінені інструменти:** `list_containers`, `get_server_status`, `cleanup_dry_run`, `run_cleanup` отримують опційний параметр `server` (назва або id; без нього `local` або єдина нода; якщо нод кілька і параметр не передано, повертається помилка зі списком). `list_projects`/`get_project` повертають `server`.
- **Нові admin-інструменти:**
  - `create_server_join_token` (повертає команду встановлення агента);
  - `server_action` (`check` | `sync_proxy` | `rekey`).
  - **Інструменту, який приймає пароль сервера, НЕ робимо.** Паролі через MCP не передаються.
- `check_domain_dns` порівнює з IP ноди відповідного проєкту (якщо домен уже прив'язаний) або повертає збіги з усіма нодами.
- Онови таблицю в README і тести `mcp-domains.test.ts` та нові.

---

## 8. UI (`apps/web`)

- **Сайдбар:**
  - новий розділ **Servers** зверху секцій Docker/Server;
  - **перемикач поточного сервера** (dropdown зі статус-крапкою), який визначає контекст сторінок Containers, Images, Volumes, Networks, Disk, Metrics, Cleanup, Terminal. Обраний сервер зберігається в URL (`/servers/:serverId/containers`) і в localStorage (у try/catch);
  - старі URL редіректять на `/servers/local/...`.
- **Сторінка `Servers`:** картки або таблиця: назва, бейдж транспорту (`SSH` / `Agent` / `Local`), статус, IP, CPU/RAM/disk зі спарклайнами, кількість проєктів, версія агента, «востаннє на зв'язку». Порожній стан: CTA «Додати сервер».
- **Майстер `Add server`:** дві вкладки:
  1. **«IP і пароль»** (рекомендовано, за замовчуванням): форма → лог кроків → діалог підтвердження відбитка → готово;
  2. **«Команда для агента»:** кнопка «Згенерувати команду» → `CopyField` з командою + таймер дії токена + live-індикатор «чекаємо підключення агента…», який автоматично переходить на сторінку сервера після enroll.
- **Сторінка сервера** `/servers/:id`, таби: Overview (метрики, алерти, проєкти на сервері), Containers, Images, Volumes, Networks, Disk, Metrics, Cleanup, Terminal, Settings. У Settings: перейменувати, IP, транспорт і його перемикання, rotate key, прийняти новий host key, оновити агента, видалити сервер.
- **New project:** селект сервера зі статусом; офлайн-ноди вимкнені.
- **Проєкт:** у хедері бейдж сервера (лінк на сервер). Якщо нода offline, банер «Сервер X недоступний з …».
- **Overview:** блок «Servers» зі статусами, глобальні алерти з назвою сервера.
- **Command palette:** «Перейти до сервера …», «Додати сервер», «Shell на сервері …».
- **Topbar:** алерти `server_offline` / `host_key_mismatch`.
- Дотримуйся дизайн-системи (`ui/*`, токени, Badge tone, Toast, Modal/ConfirmDialog з «введіть назву» для видалення).

---

## 9. План максимум (після базової мультисерверності)

Кожен пункт — окрема фіча з власним розділом у CHANGELOG.

1. **Перенесення проєкту між серверами** (`Project → Settings → Move to server`), майстер:
   - preflight: вільне місце, порти, архітектура;
   - зупинка на старій ноді (опційно «з мінімальним даунтаймом»: спочатку копіювання volumes, потім фінальна синхронізація);
   - копіювання volumes: `docker run --rm -v vol:/v alpine tar -C /v -c .` на старій ноді → потік через панель → `tar -x` у новий volume на новій ноді, з прогресом;
   - копіювання невідстежуваних файлів каталогу проєкту (`./data` тощо) тим самим способом;
   - деплой поточного live-коміту на нову ноду;
   - перевірка health і підказка змінити DNS (домени переходять у `pending_dns` для нової ноди);
   - стара копія лишається зупиненою N днів, потім її можна видалити кнопкою.
2. **Окремий builder і registry:**
   - setting «Де збирати»: на ноді проєкту (як зараз) / на панелі / на вибраній ноді-builder;
   - registry: GHCR (токен у налаштуваннях) або self-hosted `registry:2` на панелі за доменом з basic auth;
   - теги `<registry>/<slug>-<svc>:<sha7>`; деплой на ноді робить `pull` + `up --no-build`;
   - rollback використовує теги з registry, тож переживає cleanup на ноді.
3. **Бекапи:**
   - `panel.db` (через `VACUUM INTO`) + `.env.panel` → S3-сумісне сховище (endpoint, bucket, ключі; підходить MinIO) за розкладом, з ротацією;
   - бекапи volumes проєктів за політикою (вибрані volumes, розклад, retention), з підказкою щодо консистентності для БД: `pg_dump` через `exec` у контейнері замість копії volume;
   - сторінка «Backups» з відновленням: volume → нода, `panel.db` → інструкція + CLI `install.sh --restore`.
4. **«Відновити сервер з нуля»:**
   - сервер перевстановили, host key змінився → прийняти новий ключ → «Re-provision»;
   - онбординг повторно ставить Docker і стек і деплоїть **усі проєкти сервера** на їхні останні live-деплої (з тим самим env), домени переходять у pending_dns і самі активуються;
   - якщо є бекапи volumes, пропонує відновити.
5. **Сповіщення:** Telegram-бот / email (SMTP) / generic webhook для алертів: server offline, deploy failed, disk > 85%, сертифікат спливає, host key mismatch. Налаштування на сторінці Settings → Notifications, тестова відправка.
6. **Теги/групи серверів і масові дії:**
   - фільтр за тегом, «оновити агента на всіх», «cleanup на всіх»;
   - на сторінці проєкту: «задеплоїти цей проєкт на ще один сервер» (клон проєкту з іншим `server_id` і суфіксом slug).
7. **Панель без локальної ноди:** `install.sh --panel-only` ставить панель і Caddy без доступу до docker.sock для проєктів (`local_node_enabled=false`). Документація «Переїзд панелі на окремий VPS»:
   - бекап;
   - нова панель;
   - restore `panel.db`;
   - додати старий сервер як ноду: міграційний скрипт переводить `local` → `ssh`/`agent` нода з `data_dir=/var/lib/panel`;
   - перевірка.

---

## 10. Фази і критерії приймання

Працюй строго по фазах. Після кожної фази: `pnpm check && pnpm test` зелені, оновлений `CHANGELOG.md` (Unreleased), окремий коміт з описом. Якщо мусиш відступити від цього документа, коротко зафіксуй рішення в `docs/MULTI_SERVER.md` (розділ «Рішення») і продовжуй.

**Фаза 1. Абстракція без зміни поведінки.**
- `nodes/` з `NodeTransport`, `LocalTransport`, реєстром; міграція `0005` з сервером `local`; рефакторинг усіх імпортів `lib/docker`, `compose.ts`, `cleanup`, `caddy.ts`, `sampler.ts`, `exposure.ts`, `dns.ts`, `host-terminal.ts` на `serverId`.
- ✅ Усі наявні тести проходять, ручний деплой і rollback на `local` працюють як раніше, снапшоти Caddy не змінились.

**Фаза 2. SSH-транспорт і онбординг.**
- `SshTransport`, unix-сокет-проксі для Docker і Caddy, майстер «IP + пароль», host key pinning, rotate key, remove server, сторінки Servers і сервер (Overview, Containers, Images, Volumes, Networks, Disk, Terminal).
- ✅ Чистий Ubuntu 24.04 VPS додається за IP і паролем. Пароля немає в БД (тест: пошук по дампу БД і логах). Підміна host key блокує з'єднання і дає статус `host_key_mismatch`.

**Фаза 3. Деплой, домени, метрики, cleanup на віддалених нодах.**
- `sync` через tar + маніфест, compose на ноді, скасування, Caddy і DNS для кожної ноди, метрики та алерти з `server_id`, `server_offline`, cleanup для кожної ноди.
- ✅ Проєкт з `build: .`, `./data:/data` і доменом деплоїться на ноду, отримує HTTPS. `./data` переживає 3 деплої поспіль і rollback. Скасування під час `build` вбиває процес на ноді. Вимкнення ноди дає алерт за ~2 хв, після повернення все синхронізується.

**Фаза 4. MCP, UI-полірування, документація.**
- MCP-інструменти з розділу 7.7, перемикач сервера, New project з вибором сервера, command palette, README, `docs/MULTI_SERVER.md`. Версія 0.11.0.

**Фаза 5. Агент.**
- `apps/agent`, протокол у `packages/shared`, `/agent/enroll` і `/agent/connect`, join-токени, `node/install.sh`, вкладка «Команда для агента», шлях «IP + пароль → агент», перемикання ssh ↔ agent, push-метрики, self-update.
- ✅ Нода за NAT (без вхідних портів, крім 80/443 для доменів) повністю керується. Обрив мережі на 5 хв не ламає проєкти, агент сам перепідключається. Будь-яку ноду можна перевести ssh → agent → ssh без перезапуску проєктів. Версія 0.12.0.

**Фаза 6+. План максимум** у порядку: 9.4 (відновлення сервера) → 9.3 (бекапи) → 9.1 (перенесення проєкту) → 9.5 (сповіщення) → 9.2 (builder/registry) → 9.6 → 9.7.

---

## 11. Тестування

- **Unit:** `shellQuote`; парсери host-stats; маніфест-синхронізація (додані, змінені, видалені файли; невідстежувані не чіпаються); побудова Caddy-конфігу для кількох нод; DNS з IP різних нод; протокол агента (фреймінг, back-pressure, challenge-response); join-токени (TTL, одноразовість).
- **Інтеграційні (vitest, позначити `@integration`, запускаються окремою командою `pnpm test:integration`):** `docker compose` у `test/fixtures/nodes/` піднімає:
  - контейнер **sshd + Docker-in-Docker** (наприклад, `docker:dind` + openssh) як «віддалену ноду»;
  - другий такий самий для агента.

  Сценарії: онбординг паролем; підміна host key; деплой тестового compose-проєкту з `build` і bind mount; скасування; rollback; розрив з'єднання; агент enroll і reconnect.
- **Безпека:** тест, що після онбордингу пароль не зустрічається ні в `panel.db`, ні в логах деплою чи онбордингу, ні в audit; тест, що агент відмовляє `exec` поза allowlist і `fs` поза коренями; тест, що compose на ноді не бачить змінних панелі.

---

## 12. Документація і результат

- `docs/MULTI_SERVER.md` (українською, як `ARCHITECTURE.md`): схема «панель → ноди», порівняння транспортів (коли що обирати), протокол агента, шляхи на ноді, що де зберігається, як бекапити, як переїхати панеллю на окремий VPS, розділ «Рішення».
- `README.md`: розділ «Servers», оновлена таблиця MCP, команда встановлення агента.
- `CHANGELOG.md`: 0.11.0 (multi-server + SSH) і 0.12.0 (agent), далі по фічах плану максимум.
- `install.sh`: `--panel-only`; підтримка роздачі `node/install.sh`.

**Почни з фази 1.** Перш ніж писати код, коротко (до 30 рядків) опиши в чаті, як саме розкладеш рефакторинг фази 1 по файлах. Після цього виконуй, не чекаючи підтвердження, якщо ніде немає суперечностей із цим документом.

---

## 13. Доповнення: агент на Go

Агент на нодах пишемо на Go, а не на TypeScript. Панель і веб лишаються на TS. Розділ 5 діє з такими змінами. Фаз 1–4 це не стосується, агент реалізуємо у фазі 5.

1. **Структура.** Агент — окремий Go-модуль `/agent` (go 1.23+), він не входить у pnpm-workspace.
   - `cmd/panel-agent`: команди `run`, `enroll`, `version`, `uninstall`.
   - `internal/{conn, mux, rpc, execx, fsx, sockproxy, ptyx, stats, dockerev, update, identity, config}`.
   - Залежності: `coder/websocket`, `creack/pty`, `x/sys`. Docker SDK не потрібен.
   - Логи пишемо через `slog`, контекст передаємо через `context.Context`.
2. **Протокол.** Єдине джерело правди — `/proto/agent-protocol.schema.json`.
   - `pnpm proto:gen` генерує типи для TS (`packages/shared`) і для Go (`agent/internal/proto`).
   - `pnpm check` перевіряє, що згенеровані файли актуальні.
   - Бінарні фрейми мають однаковий формат у TS і Go. Еталонні фікстури з `/proto/fixtures` перевіряють тести обох мов.
3. **Запуск.** Агент — статичний бінарник (`CGO_ENABLED=0`, amd64 і arm64), який працює як systemd-сервіс, а не в контейнері. Стек ноди містить лише Caddy, його admin-сокет лежить на хості в `/run/panel-node/caddy/admin.sock`.
4. **Безпека.**
   - `exec` дозволений лише з allowlist; процес запускається з `Setpgid`, а при скасуванні агент вбиває всю групу (`kill -pgid`).
   - `fs` працює лише в дозволених коренях, із захистом від symlink і шкідливих tar.
   - PTY агент відкриває сам, без nsenter.
5. **Роздача.** Dockerfile панелі збирає агента в окремому golang-stage. Панель роздає `/node/agent/<version>/<arch>` разом із `SHA256SUMS` і `/node/install.sh`.
6. **Self-update.** Агент завантажує новий бінарник, перевіряє SHA256 і замінює старий атомарним rename. Якщо нова версія падає, `OnFailure=panel-agent-rollback.service` повертає попередню (`.prev`).
7. **Критерії.**
   - RSS у простої менше 25 МБ.
   - Нода лишається online, навіть якщо Docker зупинено; панель показує діагностику і може перезапустити Docker.
   - Перехід ssh → agent → ssh не перезапускає проєкти.
   - `go vet`, `golangci-lint` і `go test -race` зелені.
