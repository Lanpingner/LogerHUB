import { redirect } from 'next/navigation'
import { currentOperator } from '../../lib/auth'
import { Tasks } from '../../components/Tasks'

export default async function TasksPage() {
  if (!(await currentOperator())) redirect('/login')
  return <Tasks />
}
