# Salinha — publicação e configuração com Turso

A Salinha usa dois componentes de hospedagem:

- **Netlify:** publica a interface (`index.html`).
- **Servidor Node.js:** mantém contas, sessões, salas, sinalização WebRTC, chat e configuração ICE. Ele precisa ficar em um serviço que aceite conexões HTTP e WebSocket.
- **Turso:** banco libSQL remoto para guardar contas e sessões.

O áudio, o vídeo e o compartilhamento de tela continuam trafegando diretamente entre os participantes por WebRTC. O servidor coordena a entrada nas salas e a troca de informações necessárias para iniciar/manter essas conexões.

## O que mudou nesta versão

- O banco remoto Turso é conectado por `@libsql/client`.
- As tabelas `users` e `sessions` são criadas automaticamente na primeira inicialização.
- O servidor usa o Turso quando `TURSO_DATABASE_URL` e `TURSO_AUTH_TOKEN` estão definidos.
- Para desenvolvimento local, se as duas variáveis estiverem ausentes, o servidor usa um arquivo `data/salinha.sqlite`.
- Se apenas uma das duas variáveis do Turso estiver definida, o servidor para com uma mensagem de configuração incompleta.
- Cadastro/login, sessões persistentes, hash de senha com `scrypt` e salt individual continuam funcionando. A senha original nunca é gravada.
- Interface lateral de participantes, cartões arrastáveis/redimensionáveis e controles inferiores centralizados foram mantidos.

## Requisitos

- **Node.js 22.13.0 ou superior** (o arquivo `.node-version` solicita 22.16.0).
- A interface publicada por HTTPS, necessário para microfone, câmera e compartilhamento de tela.
- Um serviço para o servidor Node.js que aceite WebSocket. O Netlify hospeda a interface estática, mas não substitui sozinho o processo Node/WebSocket contínuo.

## 1. Configurar o Turso

No painel do Turso, crie um banco libSQL e copie: 

1. **Database URL**, normalmente começando com `libsql://`.
2. **Auth Token**, gerado para esse banco.

No serviço que hospeda `server.js`, crie estas variáveis de ambiente:

| Variável | Valor |
| --- | --- |
| `TURSO_DATABASE_URL` | URL do banco Turso |
| `TURSO_AUTH_TOKEN` | Token de acesso do banco |
| `ALLOWED_ORIGIN` | Domínio exato da interface Netlify |

Exemplo de `ALLOWED_ORIGIN`: `https://seu-site.netlify.app`. Não use os exemplos literalmente: substitua pelos seus dados.

**Segurança:** nunca coloque o token em `index.html`, no GitHub, em mensagens públicas ou no repositório. Configure-o somente nas variáveis privadas do servidor. O arquivo `.env.example` contém apenas espaços reservados e pode ficar no repositório; o arquivo `.env` real não deve ser enviado.

O código cria automaticamente as tabelas `users` e `sessions`. Não é necessário executar SQL manualmente no painel do Turso.

## 2. Instalar e executar localmente (Windows)

Abra PowerShell na pasta do projeto e execute:

```powershell
npm install
```

Para testar usando o banco Turso, defina as variáveis apenas na janela atual do PowerShell (substitua pelos seus valores):

```powershell
$env:TURSO_DATABASE_URL = "libsql://SEU-BANCO-SEU-GRUPO.turso.io"
$env:TURSO_AUTH_TOKEN = "SEU_TOKEN"
npm start
```

Para rodar sem Turso, remova essas variáveis da janela atual e execute `npm start`; o servidor criará `data/salinha.sqlite` localmente:

```powershell
Remove-Item Env:TURSO_DATABASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:TURSO_AUTH_TOKEN -ErrorAction SilentlyContinue
npm start
```

O servidor informa no console se está usando Turso Cloud ou o banco local. A rota `/health` deve retornar `ok: true` e a quantidade de contas.

## 3. Configurar o serviço Node.js

Use um provedor que aceite aplicação Node.js de processo contínuo e WebSocket. Em geral, configure:

- **Build Command:** `npm install --omit=dev`
- **Start Command:** `npm start`
- **Node:** 22.13.0 ou superior
- Variáveis privadas: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` e `ALLOWED_ORIGIN`.

O endereço público do servidor deve suportar HTTPS e WebSocket seguro (`wss://`). Após publicar, teste `https://SEU-SERVIDOR/health` e `https://SEU-SERVIDOR/ice`.

### Exemplo de hospedagem gratuita do servidor: Northflank

O Northflank oferece um plano Sandbox com até 2 serviços, 2 jobs e até US$ 20/mês em recursos; exige um método de pagamento válido para verificação. O serviço pode permanecer ativo sem suspensão automática por inatividade. Confirme os limites exibidos na sua conta antes de publicar.

1. Acesse <https://northflank.com/> e crie uma conta.
2. Conecte o GitHub e permita acesso ao repositório do Salinha.
3. Crie um projeto e depois um serviço do tipo **Combined**.
4. Escolha o repositório e a branch que contém este projeto.
5. Em Build Options, escolha **Buildpack** para detectar o projeto Node.js pelo `package.json`.
6. Configure o Build Command como `npm install --omit=dev` e mantenha o Start Command como `npm start`, caso esses campos sejam exibidos.
7. Em Environment Variables, adicione `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` e `ALLOWED_ORIGIN`.
8. Em Networking, adicione a porta pública `3000`, protocolo `HTTP`. A plataforma fornece o endpoint HTTPS e encaminha WebSocket por HTTP/1.1 ou HTTP/2.
9. Crie o serviço e aguarde a conclusão do deploy. Copie o domínio público gerado.
10. Teste `https://SEU-DOMINIO/health`; depois coloque esse endereço em `SERVER_URL` no `index.html` e publique novamente a interface na Netlify.

O Northflank aceita WebSocket em portas públicas HTTP/HTTPS. Para documentação e limites atualizados, consulte <https://northflank.com/docs/v1/application/network/networking-on-northflank> e <https://northflank.com/pricing>.

## 4. Atualizar a Netlify

1. Publique a pasta raiz que contém `index.html`.
2. Build command: vazio.
3. Publish directory: `.`
4. No começo do script de `index.html`, substitua o texto `https://COLE-A-URL-DO-SERVIDOR-AQUI` pela URL HTTPS do seu servidor Node.js (sem barra final).

Exemplo: `const SERVER_URL = 'https://seu-servidor.example';`

O WebSocket é derivado automaticamente dessa URL, usando `wss://` para HTTPS. A origem da Netlify precisa coincidir com `ALLOWED_ORIGIN` no servidor.

## 5. Como usar o login

1. Na primeira visita, escolha **Criar uma conta**.
2. Informe um login de 3 a 24 caracteres (letras, números, ponto, hífen ou sublinhado), uma senha com pelo menos 8 caracteres e o apelido público.
3. Nas visitas seguintes, entre com o mesmo login e senha. O apelido será recuperado automaticamente.
4. O botão **Sair da conta** encerra a sessão atual. O navegador guarda um token de sessão, não a senha.

As sessões expiram após 30 dias. Não há recuperação de senha nesta versão.

## 6. Verificação depois da publicação

- `https://SEU-SERVIDOR/health` — deve retornar `ok: true`, salas, conexões e quantidade de contas.
- `https://SEU-SERVIDOR/ice` — deve retornar a configuração ICE em JSON.
- Crie uma conta, saia e entre novamente para confirmar que o apelido é recuperado.
- Crie uma sala e teste com dois dispositivos em redes diferentes, incluindo Wi-Fi e dados móveis.
- Teste microfone, câmera, compartilhamento de tela e chat.

## Limitações importantes

- O Turso guarda as contas e sessões; não hospeda o servidor Node.js nem mantém salas/WebSockets ativos.
- As salas e o chat continuam em memória. Se o servidor reiniciar ou for suspenso, os participantes precisam se reconectar e o chat anterior não será recuperado.
- O limite atual é de 8 participantes por sala, em topologia WebRTC P2P em malha.
- STUN não substitui TURN. Redes com NAT/firewall restritivo podem exigir um provedor TURN e credenciais próprias.
- O banco local criado sem as variáveis do Turso é independente do banco remoto; as contas de um não são copiadas automaticamente para o outro.

## Áudio do compartilhamento no Firefox

O Firefox não oferece captura nativa de áudio de sistema/aba pelo `getDisplayMedia()` nos mesmos moldes do Chrome/Edge. A aplicação mantém duas alternativas:

1. **Dispositivo de áudio virtual:** no Windows, instale e configure um cabo virtual (por exemplo VB-CABLE), encaminhe o áudio do aplicativo para a entrada virtual e selecione a saída de gravação correspondente no menu de áudio da Salinha. Use fones para evitar eco.
2. **Extensão Tab Audio Share:** <https://addons.mozilla.org/en-US/firefox/addon/tab-audio-share/>. O complemento captura mídias HTML5 (`<audio>`/`<video>`) de uma aba; não captura áudio geral do sistema, sons de página fora desses elementos nem conteúdo DRM. Revise as permissões antes de instalar.

A extensão é mais adequada para compartilhar um vídeo/áudio HTML5 em uma aba, não para transmitir áudio de jogos, aplicativos de desktop ou o som inteiro do computador.
