# snake-server

## Deploy a Frankfurt server

Use Render's one-click setup for the free Frankfurt service:

[Deploy Snake Server to Render](https://render.com/deploy?repo=https://github.com/AndriiOhiienko/snake-server)

The service is described in `render.yaml`. After deployment, Render shows its public address.

## Turso Cloud на Render

Поддержка удалённой базы libSQL включается двумя переменными Render:

- TURSO_DATABASE_URL — адрес отдельной базы, выданный Turso (libsql://…).
- TURSO_AUTH_TOKEN — токен этой базы с правом записи, добавляется прямо в Environment сервиса Render.

На бесплатном Render не задавайте SNAKE_LADDER_DB. Эта переменная нужна для локальных проверок с файловой базой. Не добавляйте токен в репозиторий или Blueprint. Для выпуска используйте Save only при добавлении переменных и затем разверните ветку релиза. При запуске сервер создаст таблицы автоматически. Если база недоступна на этапе запуска, сервер не откроет порт, а в лог попадёт сообщение без реквизитов подключения.

Проверка после развёртывания: запрос к / возвращает release:1.7.0, protocol:6 и accounts:true.
Выполните регистрацию и завершите рейтинговую партию с отдельным тестовым игровым аккаунтом,
перезапустите сервис и убедитесь, что вход и результат сохранились. До этого оставьте версию игрокам прежней.
