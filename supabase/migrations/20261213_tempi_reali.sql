-- Tempi reali misurati dalle timbrature, per aiutare la stima AI dei lavori e del tempario.
-- Per tipo di lavoro (almeno 5 lavori conclusi) e per tipo+modello (almeno 3): mediana e 75 percentile in minuti.
create or replace function public.acc_tempi_reali(p_u integer, p_p text) returns jsonb
language plpgsql security definer set search_path to 'public','extensions' as $$
begin
  perform acc_chk(p_u,p_p);
  return jsonb_build_object(
    'tipi', (select coalesce(jsonb_agg(x order by x.n desc),'[]'::jsonb) from (
       select q.type as tipo, count(*) as n,
              round(percentile_cont(0.5) within group (order by q.w))::int as med,
              round(percentile_cont(0.75) within group (order by q.w))::int as p75
       from (select type, (t_out-t_in-coalesce(paused_ms,0))/60000.0 as w from log
             where t_out is not null and type in ('Tagliando','Freni','Diagnosi','Gomme','Frizione','Distribuzione','Sospensioni')
               and (t_out-t_in-coalesce(paused_ms,0))>=300000) q
       group by q.type having count(*)>=5) x),
    'modelli', (select coalesce(jsonb_agg(x order by x.n desc),'[]'::jsonb) from (
       select q.type as tipo, mode() within group (order by q.modello) as modello, count(*) as n,
              round(percentile_cont(0.5) within group (order by q.w))::int as med,
              round(percentile_cont(0.75) within group (order by q.w))::int as p75
       from (select type, trim(modello) as modello, (t_out-t_in-coalesce(paused_ms,0))/60000.0 as w from log
             where t_out is not null and nullif(trim(coalesce(modello,'')),'') is not null
               and type in ('Tagliando','Freni','Diagnosi','Gomme','Frizione','Distribuzione','Sospensioni')
               and (t_out-t_in-coalesce(paused_ms,0))>=300000) q
       group by q.type, lower(q.modello) having count(*)>=3 limit 40) x)
  );
end $$;
