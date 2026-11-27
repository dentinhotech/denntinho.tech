# Dentinho Tech - Supabase

Esta pasta e uma copia separada do projeto original. Ela usa Supabase Auth,
Postgres com Row Level Security e Storage privado para os anexos. O projeto
original em `dentinho_tech` e o backend XAMPP nao foram alterados.

## Configuracao

1. Crie um projeto no Supabase.
2. No SQL Editor do projeto, execute `supabase/schema.sql`.
   O script cria automaticamente o bucket privado `radiografia` e suas politicas
   de acesso. Nao e necessario cria-lo manualmente no Storage.
3. Em **Project Settings > API**, copie a URL do projeto e a chave publica
   `anon`/publishable para `supabase-config.js`.
4. Nunca coloque uma chave `service_role` ou outra chave secreta no navegador.
   O app usa somente a chave publica e depende das politicas RLS do schema.
5. Em **Authentication > URL Configuration**, configure o Site URL e as URLs de
   redirecionamento para o endereco local/de producao, incluindo `index.html` e
   `secretaria.html` (ou uma regra que aceite ambos).
6. Sirva esta pasta por HTTP ou HTTPS (por exemplo, com a extensao Live Server do
   VS Code). Nao abra `index.html` nem `secretaria.html` diretamente como arquivo.

Sem URL e chave publica validas, a tela de login informa que o Supabase precisa
ser configurado. As contas novas podem precisar confirmar o e-mail, conforme a
configuracao de Authentication do projeto. Se o link de confirmacao expirar,
informe o e-mail no login e use **Reenviar confirmacao de e-mail**; utilize o
link mais recente uma unica vez.

## Contas e permissoes

- O cadastro publico cria somente contas de **Aluno**.
- A escolha do perfil na tela de login nao concede permissao: o perfil real vem
  da tabela `profiles`.
- Todo cadastro novo fica com status **Pendente** ate a secretaria aprovar.
- Alunos e professores entram pelo `index.html`; a secretaria usa o portal
  separado `secretaria.html`, que nao aparece como opcao no login geral.
- O portal tem codigo proprio em `secretaria.js` e `secretaria-config.js`.
  Reutiliza a mesma URL e chave publica do projeto, mas mantem uma sessao de
  autenticacao separada do app principal.
- Compartilhe o endereco direto do portal somente com a secretaria, por exemplo
  `https://seu-dominio/secretaria.html`. O acesso ainda exige uma conta
  aprovada com papel **Secretario**.
- Pelo portal, a secretaria pode aprovar cada cadastro como **Aluno**,
  **Professor** ou **Secretario**.
- Para criar a primeira secretaria em um banco novo, cadastre uma conta pelo app,
  confirme o e-mail se necessario e execute no SQL Editor:

  ```sql
  update public.profiles
  set role = 'Secretario', account_status = 'Aprovado'
  where id = (select id from auth.users where email = 'secretaria@exemplo.com');
  ```
- Para conceder acesso de **Professor**, crie/confirme a conta pelo app e depois
  execute no SQL Editor, como administrador, substituindo o e-mail:

  ```sql
  update public.profiles
  set role = 'Professor', account_status = 'Aprovado'
  where id = (select id from auth.users where email = 'professor@exemplo.com');
  ```

- Alunos acessam e alteram apenas seus proprios prontuarios.
- Professores podem consultar prontuarios e aprovar com uma nota obrigatoria de
  0 a 10 pela funcao protegida `approve_patient_record`, ou devolve-los para
  edicao com justificativa obrigatoria pela funcao `return_patient_record`.
- O aluno ve a justificativa, pode corrigir o prontuario devolvido e envia-lo
  novamente para avaliacao. Nota, justificativa e identificacao do professor
  ficam protegidas no banco e acompanham o PDF do prontuario.
- Se o banco ja existir, execute novamente `supabase/schema.sql` no SQL Editor
  para aplicar as novas colunas, status e funcoes de avaliacao.
- Os arquivos ficam no bucket privado `radiografia`, com caminhos limitados
  ao usuario que fez o envio. Professores podem visualiza-los por links
  temporarios assinados.

## Atualizacao em tempo real

O app recebe atualizacoes de prontuarios pela assinatura Realtime do Supabase,
respeitando as politicas RLS: alunos acompanham os proprios prontuarios e
professores acompanham os prontuarios visiveis para eles. Como o schema pode ja
ter sido executado antes, habilite a tabela na publicacao `supabase_realtime`
executando este bloco uma vez no SQL Editor:

```sql
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'patient_records'
  ) then
    alter publication supabase_realtime add table public.patient_records;
  end if;
end;
$$;
```

## Dados

O projeto Supabase inicia vazio. Nenhum prontuario, usuario, senha ou arquivo do
projeto original foi copiado ou enviado ao Supabase. Os anexos enviados por esta
copia ficam no Storage; as informacoes do prontuario ficam em `patient_records`.

Supabase substitui o backend e o banco do XAMPP; para publicar a interface,
hospede os arquivos estaticos em um servico web (ou use Live Server durante o
desenvolvimento).
