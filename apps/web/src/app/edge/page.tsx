import { redirect } from 'next/navigation'
import { currentOperator } from '../../lib/auth'
import { Edge } from '../../components/Edge'

export default async function EdgePage() {
  if (!(await currentOperator())) redirect('/login')
  return <Edge />
}
