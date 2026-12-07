-- Agape Kiddie City Academy ERP — correctness & security fixes
--
-- Applies the changes needed for:
--   1. Atomic fee payments (invoice + payment + receipt in one transaction)
--   2. A database-level guard against overpaying an invoice
--   3. Atomic "first account becomes admin" claim (instance lock)
--   4. A unique index preventing double-billing a pupil for the same term
--   5. Receipt numbers that never truncate at 9999
--   6. Non-negative amount constraints on fee_invoices (NOT VALID for legacy rows)
--
-- Safe to run more than once. Paste this whole file into
-- Supabase Dashboard → SQL Editor → Run.
-- (supabase/schema.sql contains the fresh install; run schema.sql first on a
-- new project, then this file.)
--
-- NOTE: if step 4 finds duplicate invoices it prints a notice and SKIPS the
-- unique index instead of failing — everything else still applies. Resolve the
-- duplicates (search fee_invoices grouped by pupil_id, term, academic_year),
-- then re-run this file.

-- ---------------------------------------------------------------------------
-- 1 + 2. Atomic payment recording with overpayment protection
-- ---------------------------------------------------------------------------
-- The app prefers this function when it exists. It locks the invoice row,
-- rejects payments that exceed the outstanding balance, writes the payment
-- and the receipt in the same transaction, and rolls everything back
-- together if anything fails.
create or replace function public.record_payment(
  p_invoice_id bigint,
  p_amount_paid numeric,
  p_note text default null,
  p_issued_by text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv       public.fee_invoices%rowtype;
  v_pupil     public.pupils%rowtype;
  v_payment   public.payments%rowtype;
  v_receipt   public.receipts%rowtype;
  v_receipt_ok boolean := false;
  v_new       numeric(12, 2);
  v_remaining numeric(12, 2);
  v_status    text;
begin
  if p_amount_paid is null or p_amount_paid <= 0 then
    raise exception 'INVALID_AMOUNT' using errcode = 'P0001';
  end if;

  -- Lock the invoice row for the duration of this transaction.
  select * into v_inv
    from public.fee_invoices
   where id = p_invoice_id
   for update;
  if not found then
    raise exception 'INVOICE_NOT_FOUND' using errcode = 'P0001';
  end if;

  v_remaining := v_inv.amount_billed - v_inv.amount_paid;
  if p_amount_paid > v_remaining then
    raise exception 'OVERPAYMENT:%', to_char(v_remaining, 'FM999999990.00')
      using errcode = 'P0001';
  end if;

  v_new := v_inv.amount_paid + p_amount_paid;
  v_status := case when v_new >= v_inv.amount_billed then 'Paid'
                   when v_new > 0 then 'Partial'
                   else 'Unpaid' end;

  update public.fee_invoices
     set amount_paid = v_new,
         status = v_status
   where id = p_invoice_id;

  insert into public.payments (invoice_id, amount_paid, note)
  values (p_invoice_id, p_amount_paid, p_note)
  returning * into v_payment;

  select * into v_pupil from public.pupils where id = v_inv.pupil_id;

  -- If the receipts table is not set up, keep the payment but skip the receipt.
  begin
    insert into public.receipts (
      payment_id, invoice_id, pupil_id, pupil_name, pupil_class, term, academic_year,
      description, amount_paid, amount_billed, total_paid, balance_after,
      payment_type, note, issued_by
    ) values (
      v_payment.id, p_invoice_id, v_inv.pupil_id,
      coalesce(v_pupil.full_name, 'Unknown pupil'),
      coalesce(v_pupil.class_level, v_pupil.section),
      v_inv.term, v_inv.academic_year, v_inv.description,
      p_amount_paid, v_inv.amount_billed, v_new,
      greatest(v_inv.amount_billed - v_new, 0),
      case when v_status = 'Paid' then 'Full' else 'Partial' end,
      p_note, p_issued_by
    )
    returning * into v_receipt;
    v_receipt_ok := true;
  exception
    when undefined_table then
      v_receipt_ok := false;
  end;

  return jsonb_build_object(
    'invoice_id', p_invoice_id,
    'amount_paid', v_new,
    'status', v_status,
    'receipt', case when v_receipt_ok then to_jsonb(v_receipt) else null end,
    'setup_required', not v_receipt_ok
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Atomic "first account becomes administrator" claim
-- ---------------------------------------------------------------------------
-- A single row locks the bootstrap. claim_first_admin returns true exactly
-- once, for the very first account created on an empty installation.
create table if not exists public.instance_lock (
  id smallint primary key default 1 check (id = 1),
  admin_claimed boolean not null default false,
  claimed_by uuid,
  claimed_at timestamptz
);

insert into public.instance_lock (id, admin_claimed)
values (1, false)
on conflict (id) do nothing;

create or replace function public.claim_first_admin(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  update public.instance_lock
     set admin_claimed = true,
         claimed_by = p_user_id,
         claimed_at = now()
   where id = 1
     and admin_claimed = false
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

-- Gives the bootstrap claim back when the account could not be promoted.
create or replace function public.release_first_admin(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_released boolean;
begin
  update public.instance_lock
     set admin_claimed = false,
         claimed_by = null,
         claimed_at = null
   where id = 1
     and admin_claimed = true
     and claimed_by = p_user_id
  returning true into v_released;

  return coalesce(v_released, false);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Prevent double-billing a pupil for the same term
-- ---------------------------------------------------------------------------
-- The bulk invoice endpoint does check-then-insert; this unique index makes
-- the skip atomic even under concurrent requests or client retries.
do $$
begin
  if exists (
    select 1
      from public.fee_invoices
     group by pupil_id, term, academic_year
    having count(*) > 1
  ) then
    raise notice 'fee_invoices has duplicate (pupil_id, term, academic_year) rows; skipping unique index. Resolve the duplicates and re-run this file to add it.';
  else
    execute 'create unique index if not exists fee_invoices_pupil_term_year_idx on public.fee_invoices (pupil_id, term, academic_year)';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 5. Receipt numbers: do not truncate the sequence at 9999
-- ---------------------------------------------------------------------------
alter table public.receipts alter column receipt_number set default (
  'AKC-' || to_char(now(), 'YYYYMMDD') || '-' ||
  lpad(nextval('public.receipts_number_seq')::text, 6, '0')
);

-- ---------------------------------------------------------------------------
-- 6. Guard against negative amounts / impossible statuses (legacy-safe)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fee_invoices_amounts_non_negative') then
    alter table public.fee_invoices
      add constraint fee_invoices_amounts_non_negative
      check (amount_billed >= 0 and amount_paid >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'fee_invoices_status_known') then
    alter table public.fee_invoices
      add constraint fee_invoices_status_known
      check (status in ('Unpaid', 'Partial', 'Paid')) not valid;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------------
alter table public.instance_lock enable row level security;

grant all on public.instance_lock to service_role;

revoke all on function public.record_payment(bigint, numeric, text, text) from public;
grant execute on function public.record_payment(bigint, numeric, text, text) to service_role;

revoke all on function public.claim_first_admin(uuid) from public;
grant execute on function public.claim_first_admin(uuid) to service_role;

revoke all on function public.release_first_admin(uuid) from public;
grant execute on function public.release_first_admin(uuid) to service_role;

notify pgrst, 'reload schema';
