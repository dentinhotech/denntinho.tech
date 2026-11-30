create table if not exists public.schools (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text not null default '',
  role text not null default 'Aluno'
    check (role in ('Aluno', 'Professor', 'Secretario', 'SuperAdmin')),
  account_status text not null default 'Pendente'
    check (account_status in ('Pendente', 'Aprovado', 'Rejeitado')),
  school_id uuid references public.schools (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.patient_records (
  id uuid primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null default '',
  status text not null default 'Em análise'
    check (status in ('Em análise', 'Em atendimento', 'Aguardando aprovação', 'Devolvido para edição', 'Aprovado')),
  last_visit text not null default '',
  data jsonb not null default '{}'::jsonb,
  review_grade numeric,
  review_comment text,
  reviewed_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.patient_records
  add column if not exists review_grade numeric,
  add column if not exists review_comment text,
  add column if not exists reviewed_by text;

do $$
begin
  alter table public.patient_records drop constraint if exists patient_records_status_check;
  alter table public.patient_records add constraint patient_records_status_check
    check (status in ('Em análise', 'Em atendimento', 'Aguardando aprovação', 'Devolvido para edição', 'Aprovado'));
  alter table public.patient_records drop constraint if exists patient_records_review_grade_check;
  alter table public.patient_records add constraint patient_records_review_grade_check
    check (review_grade is null or review_grade between 0 and 10);
  alter table public.patient_records drop constraint if exists patient_records_review_comment_check;
  alter table public.patient_records add constraint patient_records_review_comment_check
    check (review_comment is null or char_length(review_comment) <= 2000);
end;
$$;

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

alter table public.profiles
  add column if not exists account_status text;

alter table public.profiles
  add column if not exists school_id uuid
  references public.schools (id) on delete set null;

alter table public.profiles
  alter column account_status set default 'Pendente';

update public.profiles
set account_status = 'Aprovado'
where account_status is null;

alter table public.profiles
  alter column account_status set not null;

do $$
begin
  alter table public.profiles drop constraint if exists profiles_role_check;
  alter table public.profiles add constraint profiles_role_check
    check (role in ('Aluno', 'Professor', 'Secretario', 'SuperAdmin'));
  alter table public.profiles drop constraint if exists profiles_account_status_check;
  alter table public.profiles add constraint profiles_account_status_check
    check (account_status in ('Pendente', 'Aprovado', 'Rejeitado'));
end;
$$;

create index if not exists patient_records_owner_id_idx
  on public.patient_records (owner_id);
create index if not exists patient_records_status_idx
  on public.patient_records (status);
create index if not exists profiles_school_id_idx
  on public.profiles (school_id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  requested_role text := coalesce(new.raw_user_meta_data ->> 'requested_role', '');
  requested_school_id uuid := nullif(new.raw_user_meta_data ->> 'school_id', '')::uuid;
begin
  if requested_role not in ('Aluno', 'Professor') then
    raise exception 'O perfil solicitado deve ser Aluno ou Professor.';
  end if;

  if requested_school_id is null or not exists (
    select 1
    from public.schools
    where id = requested_school_id
      and active
  ) then
    raise exception 'Selecione uma escola ativa.';
  end if;

  insert into public.profiles (id, full_name, role, account_status, school_id)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    requested_role,
    'Pendente',
    requested_school_id
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

create or replace function public.current_user_is_professor()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'Professor'
      and account_status = 'Aprovado'
  );
$$;

create or replace function public.current_user_is_secretario()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'Secretario'
      and account_status = 'Aprovado'
      and school_id is not null
  );
$$;

create or replace function public.current_user_is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'SuperAdmin'
      and account_status = 'Aprovado'
  );
$$;

create or replace function public.current_user_school_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select school_id
  from public.profiles
  where id = auth.uid()
  limit 1;
$$;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create or replace function private.current_user_can_access_patient_owner(owner_user_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles as professor
    join public.profiles as owner_profile
      on owner_profile.school_id = professor.school_id
    where professor.id = auth.uid()
      and professor.role = 'Professor'
      and professor.account_status = 'Aprovado'
      and professor.school_id is not null
      and owner_profile.id::text = owner_user_id
  );
$$;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  new.data = coalesce(new.data, '{}'::jsonb) || jsonb_build_object('status', new.status);
  return new;
end;
$$;

drop trigger if exists patient_records_touch_updated_at on public.patient_records;
create trigger patient_records_touch_updated_at
  before update on public.patient_records
  for each row execute procedure public.touch_updated_at();

drop trigger if exists patient_records_sync_insert on public.patient_records;
create trigger patient_records_sync_insert
  before insert on public.patient_records
  for each row execute procedure public.touch_updated_at();

create or replace function public.prevent_student_approval_changes()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  is_professor boolean;
  is_resubmission boolean := false;
begin
  select public.current_user_is_professor() into is_professor;

  if auth.uid() is not null and coalesce(is_professor, false) = false then
    if tg_op = 'INSERT' then
      if new.status in ('Aprovado', 'Devolvido para edição')
        or new.data ->> 'status' in ('Aprovado', 'Devolvido para edição')
        or new.data #>> '{approval,status}' in ('Aprovado', 'Devolvido para edição')
        or nullif(trim(coalesce(new.data #>> '{approval,professor}', '')), '') is not null
        or new.review_grade is not null
        or nullif(trim(coalesce(new.review_comment, '')), '') is not null
        or nullif(trim(coalesce(new.reviewed_by, '')), '') is not null
      then
        raise exception 'Apenas professores podem avaliar ou devolver prontuarios.';
      end if;
    else
      is_resubmission := old.status = 'Devolvido para edição'
        and new.status = 'Aguardando aprovação';

      if is_resubmission then
        new.review_grade := null;
        new.review_comment := null;
        new.reviewed_by := null;
      end if;

      if (
        not is_resubmission
        and (
          new.review_grade is distinct from old.review_grade
          or new.review_comment is distinct from old.review_comment
          or new.reviewed_by is distinct from old.reviewed_by
          or nullif(trim(coalesce(new.data #>> '{approval,professor}', '')), '')
            is distinct from nullif(trim(coalesce(old.data #>> '{approval,professor}', '')), '')
        )
      ) or (
        is_resubmission
        and nullif(trim(coalesce(new.data #>> '{approval,professor}', '')), '') is not null
      )
      then
        raise exception 'Apenas professores podem alterar os dados da avaliacao.';
      end if;

      if (new.status in ('Aprovado', 'Devolvido para edição') and new.status is distinct from old.status)
        or (old.status = 'Aprovado' and new.status is distinct from old.status)
        or (
          new.data ->> 'status' in ('Aprovado', 'Devolvido para edição')
          and new.data ->> 'status' is distinct from old.data ->> 'status'
        )
        or (
          new.data #>> '{approval,status}' in ('Aprovado', 'Devolvido para edição')
          and new.data #>> '{approval,status}' is distinct from old.data #>> '{approval,status}'
        )
      then
        raise exception 'Apenas professores podem aprovar ou devolver prontuarios.';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists patient_records_prevent_student_approval on public.patient_records;
create trigger patient_records_prevent_student_approval
  before insert or update on public.patient_records
  for each row execute procedure public.prevent_student_approval_changes();

revoke all on function public.handle_new_user() from public;
revoke all on function public.touch_updated_at() from public;
revoke all on function public.prevent_student_approval_changes() from public;

alter table public.profiles enable row level security;
alter table public.patient_records enable row level security;

grant select, update (full_name, role, account_status, school_id) on public.profiles to authenticated;
grant select, insert, update, delete on public.patient_records to authenticated;
grant select on public.schools to anon, authenticated;
grant insert, update, delete on public.schools to authenticated;
grant usage on schema public to authenticated;
grant usage on schema public to anon;

create or replace function public.protect_profile_role()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  is_super_admin boolean;
  is_secretario boolean;
  secretary_school_id uuid;
begin
  if auth.uid() is null or (
    new.role is not distinct from old.role
    and new.account_status is not distinct from old.account_status
    and new.school_id is not distinct from old.school_id
  ) then
    return new;
  end if;

  select public.current_user_is_super_admin() into is_super_admin;
  select public.current_user_is_secretario() into is_secretario;

  if coalesce(is_super_admin, false) then
    if old.id = auth.uid() then
      raise exception 'O super administrador nao pode alterar o proprio papel, status ou escola.';
    end if;
    return new;
  end if;

  if not coalesce(is_secretario, false) then
    raise exception 'Somente secretaria ou super administrador pode alterar papel, aprovacao ou escola.';
  end if;

  select public.current_user_school_id() into secretary_school_id;

  if old.role not in ('Aluno', 'Professor')
    or new.role not in ('Aluno', 'Professor')
    or old.school_id is distinct from secretary_school_id
    or new.school_id is distinct from secretary_school_id
    or old.account_status <> 'Pendente'
    or new.account_status not in ('Aprovado', 'Rejeitado')
  then
    raise exception 'A secretaria so pode aprovar alunos e professores pendentes da propria escola.';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_protect_role on public.profiles;
create trigger profiles_protect_role
  before update on public.profiles
  for each row execute procedure public.protect_profile_role();
revoke all on function public.protect_profile_role() from public;

drop policy if exists "Users read own profile" on public.profiles;
create policy "Users read own profile"
  on public.profiles for select to authenticated
  using (id = auth.uid());

drop policy if exists "Users update own profile name" on public.profiles;
create policy "Users update own profile name"
  on public.profiles for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

drop policy if exists "Secretaries read all profiles" on public.profiles;
create policy "Secretaries read all profiles"
  on public.profiles for select to authenticated
  using (
    public.current_user_is_secretario()
    and role in ('Aluno', 'Professor')
    and school_id = public.current_user_school_id()
  );

drop policy if exists "Secretaries update all profiles" on public.profiles;
create policy "Secretaries update all profiles"
  on public.profiles for update to authenticated
  using (
    public.current_user_is_secretario()
    and role in ('Aluno', 'Professor')
    and school_id = public.current_user_school_id()
    and account_status = 'Pendente'
  )
  with check (
    public.current_user_is_secretario()
    and role in ('Aluno', 'Professor')
    and school_id = public.current_user_school_id()
  );

drop policy if exists "Super admins read all profiles" on public.profiles;
create policy "Super admins read all profiles"
  on public.profiles for select to authenticated
  using (public.current_user_is_super_admin());

drop policy if exists "Super admins update all profiles" on public.profiles;
create policy "Super admins update all profiles"
  on public.profiles for update to authenticated
  using (public.current_user_is_super_admin())
  with check (public.current_user_is_super_admin());

alter table public.schools enable row level security;

drop policy if exists "Super admins manage schools" on public.schools;
create policy "Super admins manage schools"
  on public.schools for all to authenticated
  using (public.current_user_is_super_admin())
  with check (public.current_user_is_super_admin());

drop policy if exists "Active schools are readable" on public.schools;
create policy "Active schools are readable"
  on public.schools for select to authenticated
  using (active);

drop policy if exists "Public can read active schools" on public.schools;
create policy "Public can read active schools"
  on public.schools for select to anon
  using (active);

drop policy if exists "Owners and professors read patient records" on public.patient_records;
create policy "Owners and professors read patient records"
  on public.patient_records for select to authenticated
  using (
    owner_id = auth.uid()
    or private.current_user_can_access_patient_owner(owner_id::text)
  );

drop policy if exists "Students create own patient records" on public.patient_records;
create policy "Students create own patient records"
  on public.patient_records for insert to authenticated
  with check (owner_id = auth.uid() and not public.current_user_is_professor());

drop policy if exists "Students update own patient records" on public.patient_records;
create policy "Students update own patient records"
  on public.patient_records for update to authenticated
  using (owner_id = auth.uid() and not public.current_user_is_professor())
  with check (owner_id = auth.uid() and not public.current_user_is_professor());

drop policy if exists "Students delete own patient records" on public.patient_records;
create policy "Students delete own patient records"
  on public.patient_records for delete to authenticated
  using (owner_id = auth.uid() and not public.current_user_is_professor());

drop function if exists public.approve_patient_record(uuid, text);
create or replace function public.approve_patient_record(
  record_id uuid,
  professor_name text,
  student_grade numeric
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  professor_full_name text;
begin
  if auth.uid() is null or not public.current_user_is_professor() then
    raise exception 'Apenas professores podem aprovar prontuarios.';
  end if;

  if student_grade is null or student_grade < 0 or student_grade > 10 then
    raise exception 'A nota deve estar entre 0 e 10.';
  end if;

  select nullif(trim(full_name), '')
  into professor_full_name
  from public.profiles
  where id = auth.uid();

  if professor_full_name is null then
    professor_full_name := nullif(trim(professor_name), '');
  end if;

  if professor_full_name is null then
    raise exception 'Informe o nome do professor.';
  end if;

  update public.patient_records
  set
    status = 'Aprovado',
    review_grade = student_grade,
    review_comment = null,
    reviewed_by = professor_full_name,
    data = jsonb_set(
      jsonb_set(
        coalesce(data, '{}'::jsonb) || jsonb_build_object('status', 'Aprovado'),
        '{approval}',
        coalesce(data -> 'approval', '{}'::jsonb) ||
          jsonb_build_object(
            'status', 'Aprovado',
            'professor', professor_full_name
          ),
        true
      ),
      '{history}',
      coalesce(data -> 'history', '[]'::jsonb) ||
        jsonb_build_array(
          jsonb_build_object(
            'date', to_char(current_date, 'DD/MM/YYYY'),
            'title', 'Prontuário aprovado',
            'description', 'Assinado e aprovado por ' || professor_full_name ||
              '. Nota do aluno: ' || student_grade::text
          )
        ),
      true
    )
  where id = record_id
    and private.current_user_can_access_patient_owner(owner_id::text)
    and (
      status = 'Aguardando aprovação'
      or data #>> '{approval,status}' = 'Solicitação enviada'
    );

  if not found then
    raise exception 'Prontuário não encontrado ou não está aguardando aprovação.';
  end if;
end;
$$;

create or replace function public.return_patient_record(
  record_id uuid,
  return_reason text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  professor_full_name text;
  reason text := trim(coalesce(return_reason, ''));
begin
  if auth.uid() is null or not public.current_user_is_professor() then
    raise exception 'Apenas professores podem devolver prontuarios.';
  end if;

  if reason = '' or char_length(reason) > 2000 then
    raise exception 'Informe uma justificativa de ate 2000 caracteres.';
  end if;

  select nullif(trim(full_name), '')
  into professor_full_name
  from public.profiles
  where id = auth.uid();

  if professor_full_name is null then
    professor_full_name := 'Professor';
  end if;

  update public.patient_records
  set
    status = 'Devolvido para edição',
    review_grade = null,
    review_comment = reason,
    reviewed_by = professor_full_name,
    data = jsonb_set(
      jsonb_set(
        coalesce(data, '{}'::jsonb) || jsonb_build_object('status', 'Devolvido para edição'),
        '{approval}',
        coalesce(data -> 'approval', '{}'::jsonb) ||
          jsonb_build_object(
            'status', 'Devolvido para edição',
            'professor', professor_full_name
          ),
        true
      ),
      '{history}',
      coalesce(data -> 'history', '[]'::jsonb) ||
        jsonb_build_array(
          jsonb_build_object(
            'date', to_char(current_date, 'DD/MM/YYYY'),
            'title', 'Prontuário devolvido para edição',
            'description', reason || ' — Professor: ' || professor_full_name
          )
        ),
      true
    )
  where id = record_id
    and private.current_user_can_access_patient_owner(owner_id::text)
    and (
      status = 'Aguardando aprovação'
      or data #>> '{approval,status}' = 'Solicitação enviada'
    );

  if not found then
    raise exception 'Prontuário não encontrado ou não está aguardando aprovação.';
  end if;
end;
$$;

revoke all on function public.current_user_is_professor() from public;
grant execute on function public.current_user_is_professor() to authenticated;
revoke all on function public.approve_patient_record(uuid, text, numeric) from public;
grant execute on function public.approve_patient_record(uuid, text, numeric) to authenticated;
revoke all on function public.return_patient_record(uuid, text) from public;
grant execute on function public.return_patient_record(uuid, text) to authenticated;

create or replace function public.review_user_account(
  account_id uuid,
  approved_role text,
  approved boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  secretary_school_id uuid;
begin
  if auth.uid() is null or not public.current_user_is_secretario() then
    raise exception 'Somente secretaria pode aprovar contas.';
  end if;

  select school_id
  into secretary_school_id
  from public.profiles
  where id = auth.uid();

  if secretary_school_id is null then
    raise exception 'A conta da secretaria precisa estar associada a uma escola.';
  end if;

  if approved then
    if approved_role is null or approved_role not in ('Aluno', 'Professor') then
      raise exception 'Papel informado invalido.';
    end if;

    update public.profiles
    set role = approved_role,
        account_status = 'Aprovado'
    where id = account_id
      and account_status = 'Pendente'
      and role in ('Aluno', 'Professor')
      and school_id = secretary_school_id;
  else
    update public.profiles
    set account_status = 'Rejeitado'
    where id = account_id
      and account_status = 'Pendente'
      and role in ('Aluno', 'Professor')
      and school_id = secretary_school_id;
  end if;

  if not found then
    raise exception 'Conta nao encontrada ou nao esta pendente.';
  end if;
end;
$$;

revoke all on function public.current_user_is_secretario() from public;
grant execute on function public.current_user_is_secretario() to authenticated;
revoke all on function public.current_user_is_super_admin() from public;
grant execute on function public.current_user_is_super_admin() to authenticated;
revoke all on function public.current_user_school_id() from public;
grant execute on function public.current_user_school_id() to authenticated;
revoke all on function private.current_user_can_access_patient_owner(text) from public, anon;
grant execute on function private.current_user_can_access_patient_owner(text) to authenticated;
revoke all on function public.review_user_account(uuid, text, boolean) from public;
grant execute on function public.review_user_account(uuid, text, boolean) to authenticated;

create or replace function public.delete_user_account(account_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_role text;
  target_status text;
  remaining_super_admins bigint;
begin
  if auth.uid() is null or not public.current_user_is_super_admin() then
    raise exception 'Somente o Super Admin pode excluir contas.';
  end if;

  if account_id is null or account_id = auth.uid() then
    raise exception 'Nao e permitido excluir a propria conta.';
  end if;

  perform profile.id
  from public.profiles as profile
  where profile.role = 'SuperAdmin'
    and profile.account_status = 'Aprovado'
  order by profile.id
  for update;

  select profile.role, profile.account_status
  into target_role, target_status
  from public.profiles as profile
  where profile.id = account_id
  for update;

  if not found then
    raise exception 'Conta nao encontrada.';
  end if;

  if target_role = 'SuperAdmin' and target_status = 'Aprovado' then
    select count(*)
    into remaining_super_admins
    from public.profiles as profile
    where profile.role = 'SuperAdmin'
      and profile.account_status = 'Aprovado'
      and profile.id <> account_id;

    if remaining_super_admins = 0 then
      raise exception 'Nao e permitido excluir o ultimo Super Admin ativo.';
    end if;
  end if;

  delete from auth.users
  where id = account_id;

  if not found then
    raise exception 'A conta de autenticacao nao foi encontrada.';
  end if;
end;
$$;

revoke all on function public.delete_user_account(uuid) from public, anon, authenticated;
grant execute on function public.delete_user_account(uuid) to authenticated;

insert into storage.buckets (id, name, public)
values ('radiografia', 'radiografia', false)
on conflict (id) do update set public = false;

drop policy if exists "Owners and professors read patient images" on storage.objects;
create policy "Owners and professors read patient images"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'radiografia'
    and (
      private.current_user_can_access_patient_owner((storage.foldername(name))[1])
      or (storage.foldername(name))[1] = auth.uid()::text
    )
  );

drop policy if exists "Students upload own patient images" on storage.objects;
create policy "Students upload own patient images"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'radiografia'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.current_user_is_professor()
  );

drop policy if exists "Students update own patient images" on storage.objects;
create policy "Students update own patient images"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'radiografia'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.current_user_is_professor()
  )
  with check (
    bucket_id = 'radiografia'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.current_user_is_professor()
  );

drop policy if exists "Students delete own patient images" on storage.objects;
create policy "Students delete own patient images"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'radiografia'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.current_user_is_professor()
  );

drop policy if exists "Super admins read patient image metadata" on storage.objects;
create policy "Super admins read patient image metadata"
  on storage.objects for select to authenticated
  using (
   bucket_id = 'radiografia'
   and public.current_user_is_super_admin()
  );

drop policy if exists "Super admins delete patient images" on storage.objects;
create policy "Super admins delete patient images"
  on storage.objects for delete to authenticated
  using (
   bucket_id = 'radiografia'
   and public.current_user_is_super_admin()
  );
