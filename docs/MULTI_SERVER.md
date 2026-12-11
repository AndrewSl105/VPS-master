# Panel: кілька серверів (ноди)

> Статус: **фаза 1** (абстракція ноди, поведінка не змінилась). Повне завдання описане в [MULTI_SERVER_PROMPT.md](MULTI_SERVER_PROMPT.md).
> Цей документ доповнюється з кожною фазою.

## Схема

```
            ┌──────────────── панель ────────────────┐
            │ API / UI / SQLite / git-кеш / логи     │
            │ nodes registry ── NodeTransport ───────┼──► local  (сокети й файли на тій самій машині)
            │                                        ├──► ssh    (фаза 2)
            │                                        └──► agent  (фаза 5)
            └────────────────────────────────────────┘
```

Кожен проєкт належить одному серверу (`projects.server_id`). Сервер, на якому стоїть панель, — це `local` (id `local`). Міграція `0005_servers` створює його і переносить на нього всі наявні проєкти.

## Шар `apps/api/src/nodes/`

| Файл | Що робить |
|---|---|
| `types.ts` | інтерфейс `NodeTransport`: `exec`, `fs`, `openSocket`, `openPty`, `readHostStats`, `readHostFile`, `ping`, `close` |
| `local.ts` | `LocalTransport`: поведінка до 0.11 без змін (Docker-сокет, `/host/proc`, `/host/root`, nsenter-контейнер для shell) |
| `registry.ts` | `nodes.get(serverId)`, `nodes.docker(serverId)`, `nodes.forProject(...)`, `nodes.status(...)`, `onStatusChange`, перевірка кожні 30 с |

Модулі більше не мають глобального Docker-клієнта. Вони отримують його через `dockerOf(serverId)` (`lib/docker.ts`) або `nodes.docker(serverId)`.

## Шляхи

| Що | Де | Хто пише |
|---|---|---|
| Файли проєкту (repo, `.env`, `compose.panel.yml`) | `<dataDir ноди>/projects/<slug>/…` (`projectPaths(node, slug)`) | нода |
| Логи деплоїв | `/var/lib/panel/projects/<slug>/logs` (`panelProjectPaths(slug)`) | панель |
| Git-кеш | для `local` — робоча копія в каталозі проєкту, як і раніше; для інших нод — `/var/lib/panel/git/<slug>` (фаза 3) | панель |

`dataDir`: для `local` це `DATA_DIR` панелі (`/var/lib/panel`), для інших нод — `/var/lib/panel-node`.

## Рішення

1. **`fs` у `LocalTransport` обмежено коренем `<DATA_DIR>/projects`, а не всім `DATA_DIR`.** У `DATA_DIR` лежать `panel.db` і `.env.panel` (там `PANEL_MASTER_KEY`), тому файлові операції ноди не мають до них доступу.
2. **Читання файлів хоста — окремий метод `readHostFile(path)` зі списком дозволених шляхів.** Файли os-release, hostname, конфіг ufw і `/proc/[1/]net/{fib_trie,if_inet6,dev}` лежать поза коренями `fs`. Тому замість розширення коренів є вузький метод з allowlist (`HOST_FILE_ALLOWLIST` у `nodes/types.ts`). Для SSH він буде реалізований через `cat` того самого шляху.
3. **`projects.server_id` має `DEFAULT 'local'`.** Так наявні вставки (тести, CLI) працюють без змін. Створення проєкту на іншому сервері явно передаватиме `serverId` (фаза 4).
4. **Сервер `local` міграція створює завжди, зі статусом `online`.** Міграція не бачить Docker-сокета, тому не може вирішити, чи він доступний. Під час роботи статус `local` ставить перевірка в реєстрі: якщо Docker недоступний, буде `offline`. Повне вимкнення локальної ноди (`local_node_enabled=false`, `install.sh --panel-only`) — це пункт 9.7.
5. **`servers.data_dir` для `local` лише інформаційний.** Панель завжди бере власний `DATA_DIR`, щоб не розійтися з тим, куди змонтовано `/var/lib/panel`.
6. **Міграції виконуються з вимкненими foreign keys і з `foreign_key_check` після них** (`migrateDatabase` у `db/client.ts`). Drizzle запускає міграції в одній транзакції, і `PRAGMA foreign_keys=OFF` з SQL там не діє. Без цього перестворення таблиці каскадно видалило б дочірні рядки, а `ADD COLUMN … REFERENCES … DEFAULT 'local'` SQLite відхилив би.
7. **Caddy: два різні сокети.** `admin.listen` у конфігу, який ми пушимо, — це шлях усередині контейнера Caddy ноди (`CADDY_SOCKET`), і він однаковий для всіх нод. Панель підключається до admin API через `nodes.caddyAdminSocket(serverId)`. Для `local` це той самий файл, для віддалених нод — локальний проксі-сокет (фаза 2).
8. **Docker-роути зареєстровані двічі:** `/api/servers/:serverId/…` та старі шляхи як аліаси для `local`. WebSocket-и, метрики, cleanup і shell приймають `?server=` (за замовчуванням `local`). MCP-інструменти контейнерів поки працюють з `local` або з сервером проєкту. Параметр `server` для них з'явиться у фазі 4.
9. **`readHostStats(opts?: { dockerRoot })`.** Корінь Docker (`DockerRootDir`) семплер дізнається з `docker info` ноди і передає транспорту, щоб рахувати диск Docker так само, як раніше.
10. **ULID тепер монотонний у межах однієї мілісекунди.** Без цього два записи audit в одну мілісекунду могли сортуватися у зворотному порядку (тест `mcp-domains` час від часу падав).
11. **`.env` і `compose.panel.yml` записуються атомарно (tmp + rename), як вимагає `fs.writeFile` транспорту.** Наслідок: у файлу з'являється новий inode. Контейнер, у який `.env` змонтовано окремим файлом (`./.env:/app/.env`), до свого перезапуску бачить старий вміст. Раніше запис ішов на місці, і зміни було видно одразу. Деплой однаково перезапускає змінені сервіси (`up -d`), тому на практиці різниця помітна лише для сервісів, які compose не перестворює. Ми свідомо обрали атомарність (на ноді не може лишитися напівзаписаний `.env`).
12. **Наявні порушення foreign keys не блокують старт.** `migrateDatabase` порівнює `foreign_key_check` до і після міграцій. Падає лише на нових порушеннях, а старі (сироти в БД, яка оновлюється) пише в лог попередженням.
