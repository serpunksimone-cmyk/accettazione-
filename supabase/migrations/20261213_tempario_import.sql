-- Tempario: inserimento in blocco dei tempi della casa madre (solo titolare, PIN titolare come acc_tempario_set).
-- Le voci sono per motore (chiave = tkey(motore), la stessa usata dalle schede); se la voce esiste viene aggiornata.
create or replace function public.acc_tempario_add(p_o text, p_motore text, p_righe jsonb)
returns integer language plpgsql security definer set search_path to 'public','extensions' as $$
declare mk text:=tkey(p_motore); x jsonb; n int:=0; tit text; mi int;
begin
  perform chk_own(p_o);
  if mk='' then raise exception 'Scrivi il motore'; end if;
  if jsonb_typeof(coalesce(p_righe,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_righe,'[]'::jsonb))>300 then raise exception 'Elenco non valido (massimo 300 righe)'; end if;
  for x in select * from jsonb_array_elements(coalesce(p_righe,'[]'::jsonb)) loop
    tit:=left(trim(coalesce(x->>'lavoro','')),160);
    if tit='' or tkey(tit)='' then continue; end if;
    mi:=nullif(regexp_replace(coalesce(x->>'minuti',''),'\D','','g'),'')::int;
    if mi is null or mi<1 or mi>6000 then raise exception 'Tempo non valido per «%»',tit; end if;
    insert into tempario(motore,motore_key,lavoro,lavoro_key,minuti,esterno,note)
      values(left(trim(p_motore),80),mk,tit,tkey(tit),mi,null,nullif(left(trim(coalesce(x->>'note','')),400),''))
      on conflict (motore_key,lavoro_key) do update set minuti=excluded.minuti, note=coalesce(excluded.note,tempario.note), updated_at=now();
    n:=n+1;
  end loop;
  return n;
end $$;
