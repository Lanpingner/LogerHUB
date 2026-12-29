import { redirect } from 'next/navigation'
import { currentOperator } from '../../lib/auth'
import { Bans } from '../../components/Bans'

export default async function BansPage() {
  if (!(await currentOperator())) redirect('/login')
  return <Bans />
}
