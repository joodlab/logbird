import { currentSession } from '../lib/audit';
import { hotel } from '../lib/hotel';
import { confirmBooking, signIn } from './actions';

export default async function Page() {
  const session = await currentSession();
  const bookings = session ? await hotel().list(session) : [];
  return (
    <main>
      <h1>{session ? session.tenant.name : 'Fictional hotel'}</h1>
      <form action={signIn}>
        <button name="token" value="demo-lina">
          Sign in as Lina, Azure Hotels
        </button>{' '}
        <button name="token" value="demo-omar">
          Sign in as Omar, Cedar Inn
        </button>
      </form>
      <ul>
        {bookings.map(({ id, room, status, notifiedAt }) => (
          <li key={id}>
            <form action={confirmBooking}>
              {room}: {status}
              {notifiedAt ? ', guest notified' : ''} <input type="hidden" name="id" value={id} />
              {status === 'held' ? <button>Confirm {room}</button> : null} <a href={`/api/bookings/${id}/history`}>History of {room}</a>
            </form>
          </li>
        ))}
      </ul>
    </main>
  );
}
