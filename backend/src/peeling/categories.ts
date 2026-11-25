import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { text, type SapSql } from '../sap/db'
import { PEELING_PERSON } from '../queries/peeling'

// Categories of peelers (Male, Female, a shift, a team) kept on the Peeling page. A person is in at most one.

export type PeelingCategory = { id: string; name: string; people: string[] }
/** Someone seen at the scale recently, or already in a category, with the category they are in. */
export type PeelingPersonChoice = { name: string; cardNo: string | null; categoryId: string | null }

export const categoryNameSchema = z.object({ name: z.string().trim().min(1).max(40) })
export const categoryUpdateSchema = z.object({
  name: z.string().trim().min(1).max(40),
  people: z.array(z.string().trim().min(1).max(200)).max(2000),
})

/** People offered in the picker: anyone weighed in this many days, plus everyone already in a category. */
const RECENT_DAYS = 120

function isNameTaken(error: unknown): boolean {
  const e = error as { code?: string; constraint_name?: string }
  return e?.code === '23505' && e?.constraint_name === 'peeling_categories_name_unique'
}

export async function listCategories(sql: SapSql): Promise<PeelingCategory[]> {
  const rows = await sql`
    select c.id, c.name, coalesce(array_agg(p.person order by p.person) filter (where p.person is not null), '{}') as people
    from peeling_categories c
    left join peeling_person_categories p on p.category_id = c.id
    group by c.id, c.name, c.created_at
    order by c.created_at, c.name`
  return rows.map((row) => ({ id: String(row.id), name: String(row.name), people: (row.people as string[]) ?? [] }))
}

export async function listPeopleChoices(sql: SapSql): Promise<PeelingPersonChoice[]> {
  const rows = await sql`
    with seen as (
      select ${sql.unsafe(PEELING_PERSON)} as name, max(card_no) as card_no
      from peeling_weighments
      where weighed_at >= (select max(weighed_at) from peeling_weighments) - make_interval(days => ${RECENT_DAYS})
      group by 1
    )
    select coalesce(s.name, p.person) as name, s.card_no, p.category_id
    from seen s
    full join peeling_person_categories p on p.person = s.name
    order by 1`
  return rows.map((row) => ({ name: String(row.name), cardNo: text(row.card_no), categoryId: text(row.category_id) }))
}

export async function createCategory(sql: SapSql, name: string): Promise<PeelingCategory | 'name_taken'> {
  const id = `pct_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  try {
    await sql`insert into peeling_categories (id, name) values (${id}, ${name})`
    return { id, name, people: [] }
  } catch (error) {
    if (isNameTaken(error)) return 'name_taken'
    throw error
  }
}

/**
 * Renames a category and makes `people` its whole membership: anyone left out leaves it, and anyone named who was
 * in another category moves here.
 */
export async function updateCategory(
  sql: SapSql,
  id: string,
  input: { name: string; people: string[] },
): Promise<'ok' | 'not_found' | 'name_taken'> {
  const people = [...new Set(input.people)]
  try {
    return await sql.begin(async (tx) => {
      const renamed = await tx`update peeling_categories set name = ${input.name} where id = ${id} returning id`
      if (renamed.length === 0) return 'not_found' as const
      await tx`delete from peeling_person_categories where category_id = ${id} and not (person = any(${people}::text[]))`
      if (people.length) {
        await tx`
          insert into peeling_person_categories (person, category_id)
          select person, ${id} from unnest(${people}::text[]) as t(person)
          on conflict (person) do update set category_id = excluded.category_id`
      }
      return 'ok' as const
    })
  } catch (error) {
    if (isNameTaken(error)) return 'name_taken'
    throw error
  }
}

/** Deletes the category; its people become uncategorised. */
export async function deleteCategory(sql: SapSql, id: string): Promise<boolean> {
  const gone = await sql`delete from peeling_categories where id = ${id} returning id`
  return gone.length > 0
}
