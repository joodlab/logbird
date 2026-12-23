<?php

declare(strict_types=1);

namespace Logbird;

enum EventState: string
{
    /** No answer settled the event. Logbird may already hold it. Sending the same bytes again is safe. */
    case Pending = 'pending';

    /** Logbird answered that it stored the event. */
    case Delivered = 'delivered';

    /** Logbird refused the event and named the reason. Sending it again does not help. */
    case Rejected = 'rejected';
}
