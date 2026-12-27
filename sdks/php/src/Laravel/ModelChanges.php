<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Illuminate\Database\Eloquent\Model;

/** @internal */
final class ModelChanges
{
    /** @return list<array{field: string, before: mixed, after: mixed}> */
    public static function of(Model $model, string $replacement): array
    {
        $previous = $model->newInstance()->setRawAttributes($model->getPrevious() + $model->getRawOriginal());
        [$before, $after] = [$previous->attributesToArray(), $model->attributesToArray()];
        $changes = [];
        foreach (array_keys($model->getChanges()) as $field) {
            if ($field === $model->getUpdatedAtColumn()) {
                continue;
            }
            // attributesToArray() leaves out what the model hides.
            $shown = array_key_exists($field, $after) && ! str_contains(strtolower((string) ($model->getCasts()[$field] ?? '')), 'encrypted');
            $changes[] = ['field' => $field, 'before' => $shown ? $before[$field] ?? null : $replacement, 'after' => $shown ? $after[$field] : $replacement];
        }

        return $changes;
    }
}
