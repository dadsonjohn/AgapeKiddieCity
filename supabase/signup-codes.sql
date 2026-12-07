-- Agape Kiddie City Academy ERP — single-use signup codes
--
-- Lets an administrator generate one-time codes that create exactly one
-- account, scoped to a role (Teacher or Admin). Each code is consumed
-- atomically the moment the account is created, so a code cannot be used
-- twice — even under concurrent signups. Accounts created through a code
-- carry `signup_code_id` in their auth user_metadata, which is how the
-- Team page groups accounts under the code that created them.
--
-- Safe to run more than once. Apply AFTER supabase/schema.sql.
-- (The original SIGNUP_INVITE_CODE environment variable keeps working as a
-- fallback: if no database code matches, the static code is accepted and
-- grants the Teacher role, exactly as before.)

create table if not exists public.signup_codes (
  id bigint generated always as identity primary key,
  code text not null unique,
  role text not null check (role in ('admin', 'teacher')),
  label text,
  created_by uuid,
  created_by_email text,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  consumed_by uuid,
  revoked_at timestamptz
);

-- Atomically marks a code as consumed and returns it. Raises INVALID_CODE
-- when the code is unknown, already used, or revoked. The row lock taken by
-- the UPDATE is what prevents two simultaneous signups from consuming the
-- same code.
create or replace function public.consume_signup_code(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.signup_codes%rowtype;
begin
  update public.signup_codes
     set consumed_at = now()
   where code = p_code
     and revoked_at is null
     and consumed_at is null
  returning * into v_row;

  if not found then
    raise exception 'INVALID_CODE' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'id', v_row.id,
    'code', v_row.code,
    'role', v_row.role
  );
end;
$$;

-- Gives a consumed code back when account creation fails after consumption.
-- Only releases codes that were never stamped with an account id.
create or replace function public.release_signup_code(p_code text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_released boolean;
begin
  update public.signup_codes
     set consumed_at = null
   where code = p_code
     and consumed_by is null
  returning true into v_released;

  return coalesce(v_released, false);
end;
$$;

-- Permissions: only the service role (the server) may use these objects.
alter table public.signup_codes enable row level security;

grant all on public.signup_codes to service_role;
grant usage, select on sequence public.signup_codes_id_seq to service_role;

revoke all on function public.consume_signup_code(text) from public;
grant execute on function public.consume_signup_code(text) to service_role;

revoke all on function public.release_signup_code(text) from public;
grant execute on function public.release_signup_code(text) to service_role;

notify pgrst, 'reload schema';
