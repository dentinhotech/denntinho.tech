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
   redirecionamento para o endereco local/de producao, incluindo `index.html`.
6. Sirva esta pasta por HTTP ou HTTPS (por exemplo, com a extensao Live Server do
   VS Code). Nao abra `index.html` diretamente como arquivo.

Sem URL e chave publica validas, a tela de login informa que o Supabase precisa
ser configurado. As contas novas podem precisar confirmar o e-mail, conforme a
configuracao de Authentication do projeto. Se o link de confirmacao expirar,
informe o e-mail no login e use **Reenviar confirmacao de e-mail**; utilize o
link mais recente uma unica vez.

## Contas, escolas e permissoes

- Novos alunos e professores escolhem uma escola existente e ficam com status
  **Pendente** ate a secretaria/diretor daquela escola avaliar a conta.
- A escolha do perfil no cadastro so permite solicitar **Aluno** ou
  **Professor**. O banco valida esses dois papeis e a escola ativa; nao e
  possivel criar uma conta de secretaria ou Super Admin pelo cadastro publico.
- O Super Admin acessa o app principal por `index.html`. No painel pode consultar
  todos os perfis, associar usuarios a escolas, promover contas existentes a
  secretaria/diretor ou Super Admin, alterar status, excluir contas e
  cadastrar/ativar/desativar escolas. A exclusao remove a conta de autenticacao,
  os prontuarios e os anexos associados; nao e permitido excluir a propria
  conta nem o ultimo Super Admin ativo.
- O painel promove contas que ja foram criadas pelo fluxo de cadastro; ele nao
  cria credenciais de autenticacao nem define senhas.
- Para iniciar, execute no SQL Editor a criacao da primeira escola e promova
  uma conta existente de secretaria a Super Admin. Substitua os valores:

  ```sql
  insert into public.schools (name)
  values ('IEEP')
  on conflict (name) do nothing;

  update public.profiles
  set role = 'SuperAdmin',
      account_status = 'Aprovado',
      school_id = (select id from public.schools where name = 'Nome da Escola')
  where id = (
    select id from auth.users where email = 'dentinhotech@gmail.com'
  );
  ```

- Contas antigas que nao possuem escola devem ser associadas a uma no painel do
  Super Admin. Isso e necessario para que secretarias possam aprovar cadastros.
- As permissoes sao aplicadas no Postgres por RLS e funcoes protegidas; esconder
  botoes na interface nao substitui essas regras.
- Mantenha o schema `private` fora dos schemas expostos pela API do Supabase;
  ele contem funcoes internas usadas pelas politicas RLS.

- Alunos acessam e alteram apenas seus proprios prontuarios.
- Professores so podem consultar prontuarios e imagens de alunos associados a
  mesma escola do professor. Associar perfis sem escola a escola correta pelo
  Super Admin; esses registros nao ficam visiveis aos professores ate isso ser
  feito.
- Professores podem aprovar prontuarios da propria escola com uma nota obrigatoria de
  0 a 10 pela funcao protegida `approve_patient_record`, ou devolve-los para
  edicao com justificativa obrigatoria pela funcao `return_patient_record`.
- O aluno ve a justificativa, pode corrigir o prontuario devolvido e envia-lo
  novamente para avaliacao. Nota, justificativa e identificacao do professor
  ficam protegidas no banco e acompanham o PDF do prontuario.
- Se o banco ja existir, execute novamente `supabase/schema.sql` no SQL Editor
  para aplicar as politicas de isolamento por escola, as funcoes de avaliacao e
  exclusao de contas e as demais atualizacoes de schema.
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
